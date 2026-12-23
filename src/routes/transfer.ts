import { FastifyInstance } from 'fastify';
import { RowDataPacket } from 'mysql2/promise';
import { mqOne } from '../db/master';
import { tq, tqOne } from '../db/tenant';
import { requireCompany } from '../middleware/context';
import { isOwnerHere } from '../lib/people-guard';
import { Ask, checkTransfer, placesFor, runTransfer, TransferError } from '../lib/transfer';

/** Move or copy files, leads and clients to another location. Owners only, at both. */
export async function registerTransfer(app: FastifyInstance): Promise<void> {

  /* A file or lead that was moved away is a record. Nothing on it changes here. */
  const ON_FILE: Record<string, string> = { parts: 'parts_lines', payments: 'ro_payments', documents: 'documents', sublets: 'sublets', promises: 'ro_promises' };
  app.addHook('preHandler', async (req, reply) => {
    if (req.method === 'GET' || req.method === 'HEAD' || !req.ctx?.company) return;
    const m = /^\/api\/(ro|leads|parts|payments|documents|sublets|promises)\/(\d+)(?:[/?]|$)/.exec(req.url);
    if (!m) return;
    const [, what, id] = m;
    const r = await tqOne<RowDataPacket>(req.ctx.company.id, what === 'ro' || what === 'leads'
      ? `SELECT moved_to_company_id AS t FROM ${what === 'ro' ? 'repair_orders' : 'leads'} WHERE id = ? AND moved_to_company_id IS NOT NULL`
      : `SELECT r.moved_to_company_id AS t FROM ${ON_FILE[what]} x JOIN repair_orders r ON r.id = x.ro_id WHERE x.id = ? AND r.moved_to_company_id IS NOT NULL`, [Number(id)]);
    if (!r) return;
    const to = await mqOne<RowDataPacket>('SELECT name FROM companies WHERE id = ?', [r.t]);
    return reply.code(409).send({ error: `This ${what === 'leads' ? 'lead' : 'file'} was moved to ${to?.name ?? 'another location'}. Work on it there.` });
  });

  const fail = (e: unknown, reply: { code: (n: number) => { send: (x: unknown) => unknown } }) => {
    if (e instanceof TransferError) return reply.code(e.code).send({ error: e.message });
    throw e;
  };

  /** Where this person can send things. Empty for anybody but an owner, and for a shop on its own. */
  app.get('/api/transfer/places', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    return isOwnerHere(ctx) ? placesFor(ctx.user.id, ctx.company!.id) : { places: [], notOwner: [] };
  });

  /** A client's files, to choose which go. */
  app.get('/api/transfer/files', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!isOwnerHere(ctx)) return reply.code(403).send({ error: 'Owner only' });
    return { files: await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT r.id, r.ro_number, CONCAT_WS(' ', v.year, v.make, v.model) AS vehicle, r.close_date IS NOT NULL AS closed
        FROM repair_orders r LEFT JOIN vehicles v ON v.id = r.vehicle_id
       WHERE r.client_id = ? AND r.voided_at IS NULL ORDER BY r.opened_at DESC`, [Number((req.query as { client?: string }).client) || 0]) };
  });

  app.post('/api/transfer/check', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!isOwnerHere(ctx)) return reply.code(403).send({ error: 'Owner only' });
    try { return await checkTransfer(ctx.company!.id, ctx.user.id, (req.body ?? {}) as Ask); } catch (e) { return fail(e, reply); }
  });

  app.post('/api/transfer', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!isOwnerHere(ctx)) return reply.code(403).send({ error: 'Owner only' });
    try {
      return { ok: true, ...await runTransfer(ctx.company!.id, { id: ctx.user.id, name: ctx.user.name }, (req.body ?? {}) as Ask) };
    } catch (e) { return fail(e, reply); }
  });
}
