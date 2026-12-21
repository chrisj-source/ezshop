import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { RowDataPacket } from 'mysql2/promise';
import { tq, tqOne, withTenantTx } from '../db/tenant';
import { requireCompany } from '../middleware/context';
import { notify } from '../notify';
import { reconcile } from '../lib/pay';
import { recount } from '../lib/payments';
import { EndKind, dropFeeBill, feeLine, feesFor, parseFees, writeFeeBill } from '../lib/endfees';

/**
 * Total loss and Canceled — the end of the road.
 *
 * Both are flags on the file, not statuses. The board synthesises the `00` lane
 * from either, so a shop reconfiguring its status board cannot break it, the
 * file keeps whatever slot it was in, and the assignments stay where they were.
 * The car simply stops appearing in a technician's own list.
 *
 * Either may carry a fee bill (lib/endfees). While it does, the fee total is the
 * file's bill and it closes like any other once paid. Lifting the flag drops the
 * fee bill and puts the repair bill back. Fees are money: somebody without the
 * money capability can mark the file but not price it.
 *
 * Pay (lib/pay): a total loss pays the shop's total-loss amount and no
 * commission. A cancellation pays nothing and recovers the drop fee.
 */
const KIND: Record<EndKind, { col: string; label: string; path: string }> = {
  total_loss: { col: 'total_loss', label: 'a total loss', path: 'total-loss' },
  cancelled:  { col: 'cancelled',  label: 'canceled',     path: 'cancel' }
};

export async function registerTotalLoss(app: FastifyInstance): Promise<void> {

  async function mark(kind: EndKind, req: FastifyRequest, reply: FastifyReply) {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.markTotalLoss) return reply.code(403).send({ error: 'Not permitted' });

    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;
    const b = (req.body ?? {}) as { note?: string; fees?: unknown };
    const note = String(b.note ?? '').trim().slice(0, 255);
    const k = KIND[kind];

    const ro = await tqOne<RowDataPacket & {
      ro_number: string; total_loss_at: Date | null; cancelled_at: Date | null; voided_at: Date | null; vehicle: string | null;
    }>(cid, `
      SELECT r.ro_number, r.total_loss_at, r.cancelled_at, r.voided_at,
             CONCAT_WS(' ', v.year, v.make, v.model) AS vehicle
      FROM repair_orders r LEFT JOIN vehicles v ON v.id = r.vehicle_id
      WHERE r.id = ?`, [id]);

    if (!ro) return reply.code(404).send({ error: 'No such repair order' });
    if (ro.voided_at) return reply.code(400).send({ error: 'That file is voided.' });
    if (ro.total_loss_at) return reply.code(400).send({ error: 'That file is already a total loss. Lift it first.' });
    if (ro.cancelled_at) return reply.code(400).send({ error: 'That file is already canceled. Lift it first.' });

    /* Fees are priced only by somebody who can see money. Anyone else marks the
       file and leaves the bill as it is, for the office to price. */
    const priced = ctx.caps.money;
    const fees = priced ? parseFees(b.fees) : [];

    const parts = await tqOne<RowDataPacket & { on_order: number }>(cid,
      `SELECT COUNT(*) AS on_order FROM parts_lines
       WHERE ro_id = ? AND state IN ('ordered','partial')`, [id]);

    await withTenantTx(cid, async (c) => {
      await c.query(
        `UPDATE repair_orders SET ${k.col}_at = NOW(), ${k.col}_by = ?, ${k.col}_note = ? WHERE id = ?`,
        [ctx.user.id, note || null, id]);
      if (priced) await writeFeeBill(c, id, fees, ctx.user.name);
      await c.query(
        `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
        [id, `Marked ${k.label}${note ? ` — ${note}` : ''}. Off the technicians’ lists; assignments left as they are.`,
         ctx.user.id, ctx.user.name]);
      await c.query(
        `INSERT INTO audit_log (user_id, user_name, entity, entity_id, action, detail)
         VALUES (?, ?, 'repair_order', ?, ?, ?)`,
        [ctx.user.id, ctx.user.name, id, kind,
         JSON.stringify({ roNumber: ro.ro_number, note, fees: priced ? feeLine(fees) : null })]);
    });

    if (priced) await recount(cid, id).catch(e => req.log.error(e));
    await reconcile(cid, id, `${kind === 'total_loss' ? 'total loss' : 'cancellation'} marked by ${ctx.user.name}`)
      .catch(e => req.log.error(e));

    await notify({
      companyId: cid,
      event: 'status.change',
      roId: id,
      title: `${kind === 'total_loss' ? 'Total loss' : 'Canceled'} — RO ${ro.ro_number}`,
      body: `${ro.vehicle || 'A file'} was marked ${k.label} by ${ctx.user.name}.` +
        (Number(parts?.on_order ?? 0) ? ` ${parts!.on_order} part lines are still on order.` : ''),
      actorUserId: ctx.user.id,
      dedupeKey: `${kind}:${id}`
    }).catch(() => undefined);

    return { ok: true, partsOnOrder: Number(parts?.on_order ?? 0), priced };
  }

  async function lift(kind: EndKind, req: FastifyRequest, reply: FastifyReply) {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.markTotalLoss) return reply.code(403).send({ error: 'Not permitted' });

    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;
    const k = KIND[kind];

    const ro = await tqOne<RowDataPacket & { ro_number: string; at: Date | null }>(cid,
      `SELECT ro_number, ${k.col}_at AS at FROM repair_orders WHERE id = ?`, [id]);
    if (!ro) return reply.code(404).send({ error: 'No such repair order' });
    if (!ro.at) return reply.code(400).send({ error: `That file is not ${k.label}.` });

    await withTenantTx(cid, async (c) => {
      await c.query(
        `UPDATE repair_orders SET ${k.col}_at = NULL, ${k.col}_by = NULL, ${k.col}_note = NULL WHERE id = ?`, [id]);
      await dropFeeBill(c, id);
      await c.query(
        `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
        [id, `${kind === 'total_loss' ? 'Total loss' : 'Cancellation'} lifted. Any fee bill dropped and the repair bill put back. ` +
          'Back in its own lane and on the technicians’ lists.', ctx.user.id, ctx.user.name]);
      await c.query(
        `INSERT INTO audit_log (user_id, user_name, entity, entity_id, action, detail)
         VALUES (?, ?, 'repair_order', ?, ?, ?)`,
        [ctx.user.id, ctx.user.name, id, `${kind}_undo`, JSON.stringify({ roNumber: ro.ro_number })]);
    });

    await recount(cid, id).catch(e => req.log.error(e));
    await reconcile(cid, id, `${kind === 'total_loss' ? 'total loss' : 'cancellation'} lifted by ${ctx.user.name}`)
      .catch(e => req.log.error(e));
    return { ok: true };
  }

  app.post('/api/ro/:id/total-loss', (req, reply) => mark('total_loss', req, reply));
  app.delete('/api/ro/:id/total-loss', (req, reply) => lift('total_loss', req, reply));
  app.post('/api/ro/:id/cancel', (req, reply) => mark('cancelled', req, reply));
  app.delete('/api/ro/:id/cancel', (req, reply) => lift('cancelled', req, reply));

  /** The fee bill on its own: read, and re-priced after the file was marked. */
  app.get('/api/ro/:id/end-fees', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.money) return reply.code(403).send({ error: 'Not permitted' });
    const id = Number((req.params as { id: string }).id);
    return { fees: await feesFor(ctx.company!.id, id) };
  });

  app.put('/api/ro/:id/end-fees', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.markTotalLoss || !ctx.caps.money) return reply.code(403).send({ error: 'Not permitted' });

    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;
    const ro = await tqOne<RowDataPacket & { ro_number: string; total_loss_at: Date | null; cancelled_at: Date | null }>(cid,
      'SELECT ro_number, total_loss_at, cancelled_at FROM repair_orders WHERE id = ?', [id]);
    if (!ro) return reply.code(404).send({ error: 'No such repair order' });
    if (!ro.total_loss_at && !ro.cancelled_at) {
      return reply.code(400).send({ error: 'Fees go on a total loss or a cancellation.' });
    }

    const fees = parseFees((req.body as { fees?: unknown } | null)?.fees);
    await withTenantTx(cid, async (c) => {
      await writeFeeBill(c, id, fees, ctx.user.name);
      await c.query(
        `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
        [id, feeLine(fees), ctx.user.id, ctx.user.name]);
      await c.query(
        `INSERT INTO audit_log (user_id, user_name, entity, entity_id, action, detail)
         VALUES (?, ?, 'repair_order', ?, 'end_fees', ?)`,
        [ctx.user.id, ctx.user.name, id, JSON.stringify({ roNumber: ro.ro_number, fees: feeLine(fees) })]);
    });
    const balance = await recount(cid, id);
    return { ok: true, fees, balance };
  });

  /** The head of the board: what is totalled or canceled and how long it has sat. */
  app.get('/api/total-losses', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;

    const rows = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT r.id, r.ro_number, r.total_loss_at, r.total_loss_note, r.cancelled_at, r.cancelled_note,
             r.status_slot, s.label AS status_label,
             DATEDIFF(NOW(), COALESCE(r.total_loss_at, r.cancelled_at)) AS days_totalled,
             c.name AS client_name,
             CONCAT_WS(' ', v.year, v.make, v.model) AS vehicle, v.color,
             (SELECT COUNT(*) FROM parts_lines p
               WHERE p.ro_id = r.id AND p.state IN ('ordered','partial')) AS parts_on_order
      FROM repair_orders r
      LEFT JOIN statuses s ON s.slot_id = r.status_slot
      LEFT JOIN clients c ON c.id = r.client_id
      LEFT JOIN vehicles v ON v.id = r.vehicle_id
      WHERE (r.total_loss_at IS NOT NULL OR r.cancelled_at IS NOT NULL)
        AND r.voided_at IS NULL AND r.close_date IS NULL
        ${ctx.caps.seesAllRepairOrders ? '' : 'AND EXISTS (SELECT 1 FROM ro_assignments a WHERE a.ro_id = r.id AND a.user_id = ?)'}
      ORDER BY COALESCE(r.total_loss_at, r.cancelled_at)`, ctx.caps.seesAllRepairOrders ? [] : [ctx.user.id]);

    return { files: rows, lane: { key: 'total_loss', label: 'Total loss & canceled', number: '00' } };
  });
}
