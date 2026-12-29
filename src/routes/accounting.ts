import { FastifyInstance, FastifyReply } from 'fastify';
import { requireCompany } from '../middleware/context';
import {
  AccountingError, billsForRo, checkRows, findCars, listBills, listPayments, MAX_ROWS, PAID_BY, payBills, pickPlaces, placesOf,
  RowIn, saveRows, vendorNames, voidBill, What
} from '../lib/accounting';
import { METHOD_LABEL, METHODS, REF_FIELD, voidPayment } from '../lib/payments';
import { actorFrom } from './audit';
import { mayTouch } from './ro';

/**
 * The Accounting screen. Every route works out the locations from the person's
 * own rights at each one; a location id in a request is never trusted alone.
 */
export async function registerAccounting(app: FastifyInstance): Promise<void> {
  const what = (v: unknown): What => v === 'payments' ? 'payments' : 'bills';
  const run = async (reply: FastifyReply, fn: () => Promise<unknown>) => {
    try { return await fn(); } catch (e) {
      if (e instanceof AccountingError) return reply.code(e.code).send({ error: e.message });
      throw e;
    }
  };

  app.get('/api/accounting', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const { places, noAccess } = await placesOf(ctx);
    if (!places.length) return reply.code(403).send({ error: 'Not permitted' });
    return { here: ctx.company!.id, places, noAccess, vendors: await vendorNames(places.filter(p => p.viewBills)), maxRows: MAX_ROWS, paidBy: PAID_BY,
      methods: METHODS.map(m => ({ key: m, label: METHOD_LABEL[m], ref: REF_FIELD[m] ?? null })) };
  });

  app.get('/api/accounting/cars', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const q = req.query as { q?: string; place?: string };
    return run(reply, async () => ({ cars: await findCars(pickPlaces((await placesOf(ctx)).places, q.place, () => true), String(q.q ?? '').slice(0, 80)) }));
  });

  app.get('/api/accounting/entries', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const q = req.query as { what?: string; place?: string; q?: string; state?: string; from?: string; to?: string };
    return run(reply, async () => {
      const w = what(q.what), list = pickPlaces((await placesOf(ctx)).places, q.place, p => w === 'bills' ? p.viewBills : p.viewPayments);
      if (!list.length) throw new AccountingError('Not permitted', 403);
      return w === 'bills' ? listBills(list, q) : listPayments(list, q);
    });
  });

  const big = { bodyLimit: 2 * 1024 * 1024 };
  app.post('/api/accounting/check', big, async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const b = (req.body ?? {}) as { what?: string; place?: unknown; rows?: RowIn[] };
    return run(reply, () => checkRows(ctx, what(b.what), b.rows ?? [], b.place));
  });

  app.post('/api/accounting/save', big, async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const b = (req.body ?? {}) as { what?: string; place?: unknown; rows?: RowIn[]; key?: string };
    return run(reply, async () => {
      const r = await saveRows(ctx, actorFrom(req), what(b.what), b.rows ?? [], b.place, String(b.key ?? ''), e => req.log.error(e));
      return 'check' in r ? reply.code(409).send({ error: 'Some rows need fixing. Nothing was saved.', check: r.check }) : r;
    });
  });

  app.post('/api/accounting/bills/pay', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const b = (req.body ?? {}) as { items?: Array<{ placeId: number; id: number }>; paidOn?: string | null; method?: string; reference?: string };
    return run(reply, async () => ({ ok: true, changed: await payBills((await placesOf(ctx)).places, b.items ?? [], b, actorFrom(req)) }));
  });

  app.post('/api/accounting/:what/:id/void', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const p = req.params as { what: string; id: string }, b = (req.body ?? {}) as { placeId?: number; reason?: string };
    return run(reply, async () => {
      if (!b.placeId) throw new AccountingError('Which location?');
      const [place] = pickPlaces((await placesOf(ctx)).places, b.placeId, x => what(p.what) === 'bills' ? x.enterBills : x.editPayments);
      if (what(p.what) === 'bills') { await voidBill(place, Number(p.id), String(b.reason ?? ''), actorFrom(req)); return { ok: true }; }
      const why = String(b.reason ?? '').trim().slice(0, 190);
      if (!why) throw new AccountingError('Say why it is being voided.');
      const r = await voidPayment(place.id, Number(p.id), why, actorFrom(req));
      if ('error' in r) throw new AccountingError(r.error, r.code);
      return { ok: true };
    });
  });

  app.get('/api/ro/:id/bills', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const id = Number((req.params as { id: string }).id);
    if (!ctx.caps.viewBills) return reply.code(403).send({ error: 'Not permitted' });
    if (!await mayTouch(ctx, id)) return reply.code(404).send({ error: 'No such repair order' });
    return { bills: await billsForRo(ctx.company!.id, id) };
  });
}
