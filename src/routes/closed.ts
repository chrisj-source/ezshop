import { FastifyInstance } from 'fastify';
import { RowDataPacket } from 'mysql2/promise';
import { tq, tqOne, texec, withTenantTx } from '../db/tenant';
import { requireCompany, requireFeature } from '../middleware/context';
import { scrubMoney } from '../permissions';
import { stagesFor } from '../lib/extinvoices';
import { correctTrigger, fireTrigger, reconcile } from '../lib/pay';
import { Basis, LABOR_TRADES, LaborEntry, Trade, priceEntry, saveCloseout } from '../lib/profit';

/**
 * Closing a file.
 *
 * `closed_at` already took a file off the board and the dates block calls it
 * "date picked up". Closing is a separate act: it puts the approval amount on
 * the books, and the date it books to is set by hand — `close_date`. A car
 * finished in April and paid in May can be booked to either, and the date can be
 * changed afterwards from the closed board, which re-books it into that month,
 * week and day. Everything on this screen and in the closed report reads
 * `close_date`, never a production date.
 *
 * The approval amount is a hard check. Parts still on order and a sublet not yet
 * returned block the close too rather than warning past it — a file closed with
 * money still going out the door is the thing this is meant to prevent.
 */

const LOOSE_ENDS = `
  (SELECT COUNT(*) FROM parts_lines p
    WHERE p.ro_id = r.id AND p.state IN ('ordered','partial','backordered')) AS parts_open,
  (SELECT COUNT(*) FROM sublets sb
    WHERE sb.ro_id = r.id AND sb.state IN ('scheduled','out')) AS sublets_open`;

interface ClosedRow extends RowDataPacket {
  id: number;
  ro_number: string;
  amount_cents: number;
  paid: number;
  close_date: string;
  opened_at: string;
  days_in_shop: number;
  /** In to picked up, only where the file carried a rental. */
  rental_days: number | null;
  /** Picked up to paid, or to today while it is still owed. */
  ar_days?: number;
  customer: string | null;
  vehicle: string | null;
  colour: string | null;
  salesperson: string | null;
  insurer: string | null;
  pay_type: string;
}

function isDate(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
}

/**
 * Who is paying. Cash-pay is the absence of an insurer, which is how the rest of
 * the app reads it — but a wholesale account is not somebody paying out of
 * pocket, and lumping the two together made every dealer car read "Cash-pay".
 * Read off the client rather than a join, so it works in the row list and in the
 * grouped report alike.
 */
const PAY_TYPE = `IF(r.insurer_client_id IS NULL,
  IF((SELECT k.kind FROM clients k WHERE k.id = r.client_id) = 'wholesale', 'wholesale', 'cash'),
  'insurance')`;
const IS_WHOLESALE = `(SELECT k.kind FROM clients k WHERE k.id = r.client_id) = 'wholesale'`;

export async function registerClosed(app: FastifyInstance): Promise<void> {

  /**
   * What the close modal needs before it opens: the amount it will book, and
   * anything that stops the close. The screen shows the blockers rather than
   * finding out on submit.
   */
  app.get('/api/ro/:id/close-check', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.closeRepairOrders) return reply.code(403).send({ error: 'Not permitted' });

    const id = Number((req.params as { id: string }).id);
    const row = await tqOne<RowDataPacket>(ctx.company!.id, `
      SELECT r.id, r.ro_number, r.amount_cents, r.close_date, r.voided_at,
             r.delivered_at, r.insurer_client_id, ${PAY_TYPE} AS pay_type,
             ${LOOSE_ENDS}
      FROM repair_orders r WHERE r.id = ?`, [id]);
    if (!row) return reply.code(404).send({ error: 'No such repair order' });

    return {
      roNumber: row.ro_number,
      amountCents: ctx.caps.money ? Number(row.amount_cents) : null,
      payType: row.pay_type,
      alreadyClosed: row.close_date !== null,
      voided: row.voided_at !== null,
      blockers: blockersFor(row),
      suggestedDate: suggestDate(row)
    };
  });

  /**
   * Close it. Marks paid or not — taking payments properly comes later, this is
   * the flag — takes the file off the production schedule and books the amount
   * to the close date.
   */
  app.post('/api/ro/:id/close', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!requireFeature(ctx, 'board', reply)) return;
    if (!ctx.caps.closeRepairOrders) return reply.code(403).send({ error: 'Not permitted' });

    const id = Number((req.params as { id: string }).id);
    const b = req.body as { paid?: boolean; closeDate?: string; note?: string };
    const cid = ctx.company!.id;

    if (b.closeDate !== undefined && !isDate(b.closeDate)) {
      return reply.code(400).send({ error: 'The close date is not a date.' });
    }

    interface CloseResult {
      code: 200 | 400 | 404;
      error?: string;
      blockers?: Array<{ what: string; where: string }>;
      closeDate?: string;
      paid?: boolean;
    }

    const result = await withTenantTx<CloseResult>(cid, async (c) => {
      const [rows] = await c.query<RowDataPacket[]>(`
        SELECT r.id, r.ro_number, r.amount_cents, r.paid_cents, r.close_date, r.voided_at,
               r.delivered_at, r.status_slot, ${LOOSE_ENDS}
        FROM repair_orders r WHERE r.id = ? FOR UPDATE`, [id]);
      const ro = rows[0];
      if (!ro) return { code: 404, error: 'No such repair order' };
      if (ro.voided_at) return { code: 400, error: 'This file is voided.' };
      if (ro.close_date) return { code: 400, error: `RO ${ro.ro_number} is already closed.` };

      const blockers = blockersFor(ro);
      if (blockers.length) {
        return {
          code: 400,
          error: blockers.length === 1 ? blockers[0].what : 'Three things first: ' + blockers.map(x => x.what).join(' '),
          blockers
        };
      }

      /* Paid is not a flag anybody sets any more: it is the balance reaching
         zero. The close screen still asks "paid?", but what it does with a yes
         is open the payment modal — by the time the close lands, the receipts
         either cover the file or they do not. */
      const approval = Number(ro.amount_cents) || 0;
      const received = Number(ro.paid_cents) || 0;
      const paid = approval > 0 && received >= approval;
      const date = isDate(b.closeDate) ? b.closeDate : suggestDate(ro);

      await c.query(`
        UPDATE repair_orders
        SET close_date = ?, closed_by = ?, paid = ?, paid_at = IF(? = 1, NOW(), NULL),
            closed_at = COALESCE(closed_at, NOW()),
            shop_fee_pct = COALESCE((SELECT CAST(ss.setting_value AS DECIMAL(6,3)) FROM shop_settings ss WHERE ss.setting_key = 'shop_fee_pct'), 0)
        WHERE id = ?`,
        [date, ctx.user.id, paid ? 1 : 0, paid ? 1 : 0, id]);

      await c.query(
        `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
        [id, `File closed, booked to ${date}. ` +
             (paid
               ? `Paid in full — ${(received / 100).toFixed(2)} received.`
               : `${((approval - received) / 100).toFixed(2)} still owed.`) +
             (b.note && b.note.trim() ? ` ${b.note.trim()}` : ''),
         ctx.user.id, ctx.user.name]);

      await c.query(
        `INSERT INTO audit_log (user_id, user_name, entity, entity_id, action, detail)
         VALUES (?, ?, 'repair_order', ?, 'close', ?)`,
        [ctx.user.id, ctx.user.name, id,
         JSON.stringify({ closeDate: date, paid, receivedCents: received,
                          balanceCents: approval - received })]);

      return { code: 200, closeDate: date, paid };
    });

    if (result.code !== 200) {
      return reply.code(result.code).send({ error: result.error, blockers: result.blockers });
    }

    /* The close stamp carries the close date, not the moment of clicking: the
       close date is what the books are keyed on, so it is what the pay period is
       worked out from too. */
    await fireTrigger(cid, id, 'file_closed', {
      at: new Date(result.closeDate + 'T12:00'),
      userId: ctx.user.id, userName: ctx.user.name, source: 'auto', note: 'file closed'
    }).catch(e => req.log.error(e));

    /* What the car made, settled once and kept. Only the people who may see the
       figures can send them — for anyone else the file closes without a sheet,
       which is exactly what the close-out screen shows them. */
    let profit = null;
    if (ctx.caps.viewPayPlans) {
      profit = await saveCloseout(cid, id, closeoutEntries(req.body), ctx.user.id, ctx.user.name)
        .catch(e => { req.log.error(e); return null; });
      /* The close stamp wrote the commission before the labor above was saved. */
      await reconcile(cid, id, `labor settled at close by ${ctx.user.name}`).catch(e => req.log.error(e));
    }

    return { ok: true, closeDate: result.closeDate, paid: result.paid, profit };
  });

  /**
   * Adjust a closed file: move its close date, or change whether it is paid.
   * Moving the date is the whole point of the date being manual, so it is a
   * first-class edit rather than a correction.
   */
  app.patch('/api/ro/:id/close', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.closeRepairOrders) return reply.code(403).send({ error: 'Not permitted' });

    const id = Number((req.params as { id: string }).id);
    const b = req.body as { closeDate?: string; paid?: boolean };
    const cid = ctx.company!.id;

    const before = await tqOne<RowDataPacket>(cid,
      `SELECT ro_number, close_date, paid FROM repair_orders WHERE id = ?`, [id]);
    if (!before) return reply.code(404).send({ error: 'No such repair order' });
    if (!before.close_date) return reply.code(400).send({ error: 'This file is not closed.' });

    const sets: string[] = [];
    const vals: unknown[] = [];
    const said: string[] = [];

    if (b.closeDate !== undefined) {
      if (!isDate(b.closeDate)) return reply.code(400).send({ error: 'The close date is not a date.' });
      const was = String(before.close_date).slice(0, 10);
      if (was !== b.closeDate) {
        sets.push('close_date = ?');
        vals.push(b.closeDate);
        said.push(`Close date moved from ${was} to ${b.closeDate}`);
      }
    }

    /* Paid used to be a toggle in this dialog. It is now the balance, so the
       only way to make a file paid is to record the money — the dialog offers
       Record payment instead, and a stray `paid` in the body is ignored rather
       than quietly overwriting what the receipts say. */

    if (!sets.length) return { ok: true, changed: false };

    vals.push(id);
    await texec(cid, `UPDATE repair_orders SET ${sets.join(', ')} WHERE id = ?`, vals);
    await texec(cid,
      `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
      [id, said.join('. ') + '.', ctx.user.id, ctx.user.name]);
    await texec(cid,
      `INSERT INTO audit_log (user_id, user_name, entity, entity_id, action, detail)
       VALUES (?, ?, 'repair_order', ?, 'close_edit', ?)`,
      [ctx.user.id, ctx.user.name, id, JSON.stringify({ changes: said })]);

    /* Moving the close date moves the file into another month, week — and pay
       period. Anything already paid on it comes back as an adjustment. */
    if (b.closeDate !== undefined) {
      await correctTrigger(cid, id, 'file_closed', new Date(b.closeDate + 'T12:00'),
        { userId: ctx.user.id, userName: ctx.user.name }).catch(e => req.log.error(e));
    }

    return { ok: true, changed: true };
  });

  /**
   * Un-close. Owner only, because it takes money back off the books and puts the
   * car back on the production schedule.
   */
  app.delete('/api/ro/:id/close', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.uncloseRepairOrders) return reply.code(403).send({ error: 'Not permitted' });

    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;
    const before = await tqOne<RowDataPacket>(cid,
      `SELECT ro_number, close_date FROM repair_orders WHERE id = ?`, [id]);
    if (!before) return reply.code(404).send({ error: 'No such repair order' });
    if (!before.close_date) return reply.code(400).send({ error: 'This file is not closed.' });

    await texec(cid, `
      UPDATE repair_orders
      SET close_date = NULL, closed_by = NULL, paid = 0, paid_at = NULL, closed_at = NULL,
          shop_fee_pct = NULL
      WHERE id = ?`, [id]);
    await texec(cid,
      `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
      [id, `File reopened — was closed to ${String(before.close_date).slice(0, 10)}. Back on the production schedule.`,
       ctx.user.id, ctx.user.name]);
    await texec(cid,
      `INSERT INTO audit_log (user_id, user_name, entity, entity_id, action, detail)
       VALUES (?, ?, 'repair_order', ?, 'close_undo', ?)`,
      [ctx.user.id, ctx.user.name, id, JSON.stringify({ was: before.close_date })]);

    /* The close stamp goes with it. A commission that paid on close comes back
       as an adjustment rather than being quietly deleted. */
    await correctTrigger(cid, id, 'file_closed', null,
      { userId: ctx.user.id, userName: ctx.user.name }).catch(e => req.log.error(e));

    return { ok: true };
  });

  /**
   * The closed board. Sorts like the production board; a flat list by default
   * with grouping by payment as a toggle on the screen, so the sort and the
   * grouping do not fight — sorting inside a group is the client's business.
   */
  app.get('/api/closed', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!requireFeature(ctx, 'board', reply)) return;
    if (!ctx.caps.closeRepairOrders && !ctx.caps.viewReports) {
      return reply.code(403).send({ error: 'Not permitted' });
    }

    const q = req.query as { from?: string; to?: string; paid?: string; sort?: string };
    const to = isDate(q.to) ? q.to : new Date().toISOString().slice(0, 10);
    const from = isDate(q.from) ? q.from : to.slice(0, 8) + '01';

    const paidClause = q.paid === 'paid' ? ' AND r.paid = 1'
      : q.paid === 'unpaid' ? ' AND r.paid = 0' : '';

    const SORTS: Record<string, string> = {
      close_date: 'r.close_date DESC, r.ro_number DESC',
      ro: 'r.ro_number DESC',
      amount: 'r.amount_cents DESC',
      days: 'days_in_shop DESC',
      /* The day the car left, which is not the close date — that is a
         bookkeeping decision and can be moved after the fact. */
      pickup: 'r.closed_at DESC',
      opened: 'r.opened_at DESC',
      customer: 'customer ASC',
      salesperson: 'salesperson ASC'
    };
    const order = SORTS[q.sort ?? 'close_date'] ?? SORTS.close_date;

    const rows = await tq<ClosedRow[]>(ctx.company!.id, `
      SELECT r.id, r.ro_number, r.amount_cents, r.paid, r.paid_at, r.close_date,
             r.opened_at, r.delivered_at, r.closed_at, ${PAY_TYPE} AS pay_type,
             /* Cycle is in-to-ready. Retroactive by definition: it reads the
                ready date the file already carries, not the close date. */
             GREATEST(DATEDIFF(COALESCE(r.delivered_at, r.closed_at, r.close_date), DATE(r.opened_at)) - r.voided_days, 0) AS days_in_shop,
             /* In to picked up — what a rental was on the hook for. */
             IF(r.rental_cost_cents > 0,
                GREATEST(DATEDIFF(COALESCE(r.closed_at, r.close_date), DATE(r.opened_at)), 0),
                NULL) AS rental_days,
             /* Picked up to paid. A/R, and it keeps running while unpaid. */
             GREATEST(DATEDIFF(COALESCE(r.paid_at, NOW()), COALESCE(r.closed_at, r.close_date)), 0) AS ar_days,
             c.name AS customer,
             TRIM(CONCAT(COALESCE(v.year,''), ' ', COALESCE(v.make,''), ' ', COALESCE(v.model,''))) AS vehicle,
             v.color AS colour,
             ic.name AS insurer,
             (SELECT a.display_name FROM ro_assignments a
               WHERE a.ro_id = r.id AND a.position_key = 'sales' LIMIT 1) AS salesperson
      FROM repair_orders r
      LEFT JOIN clients c   ON c.id = r.client_id
      LEFT JOIN clients ic  ON ic.id = r.insurer_client_id
      LEFT JOIN vehicles v  ON v.id = r.vehicle_id
      WHERE r.close_date IS NOT NULL AND r.voided_at IS NULL
        AND r.close_date >= ? AND r.close_date <= ?${paidClause}
      ORDER BY ${order}
    `, [from, to]);

    const total = rows.reduce((n, r) => n + Number(r.amount_cents), 0);
    const unpaid = rows.filter(r => r.paid === 0);
    /* A/R is the owner's and accounting's business. Nobody else gets the column,
       and the figure never leaves the server for them. */
    const seesAr = ctx.caps.viewPayPlans;
    const invStages = ctx.features.has('extinv')
      ? await stagesFor(ctx.company!.id, rows.map(x => Number(x.id))) : null;

    return {
      from, to,
      seesAr,
      extinv: !!invStages,
      rows: rows.map(r => scrubMoney({
        ...r,
        invoice: invStages ? invStages.get(Number(r.id)) ?? null : undefined,
        paid: r.paid === 1,
        ar_days: seesAr ? r.ar_days : undefined
      }, ctx.caps)),
      totals: ctx.caps.money ? {
        files: rows.length,
        totalCents: total,
        unpaidFiles: unpaid.length,
        unpaidCents: unpaid.reduce((n, r) => n + Number(r.amount_cents), 0),
        paidCents: total - unpaid.reduce((n, r) => n + Number(r.amount_cents), 0),
        /* Average days an unpaid file has been sitting — the A/R read. */
        avgArDays: seesAr && unpaid.length
          ? Math.round(unpaid.reduce((n, r) => n + Number(r.ar_days ?? 0), 0) / unpaid.length)
          : null
      } : { files: rows.length }
    };
  });

  /**
   * Closed is its own report, keyed on close date. Four cuts: month, week,
   * salesperson, and insurance against cash-pay. Unpaid is a column rather than
   * a subtraction, so the books and the chase list read off one figure.
   */
  app.get('/api/reports/closed', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.viewMoneyReports) return reply.code(403).send({ error: 'Not permitted' });

    const q = req.query as { cut?: string; from?: string; to?: string };
    const to = isDate(q.to) ? q.to : new Date().toISOString().slice(0, 10);
    const from = isDate(q.from) ? q.from : `${to.slice(0, 4)}-01-01`;

    const CUTS: Record<string, { key: string; label: string; order: string }> = {
      month: { key: `DATE_FORMAT(r.close_date, '%Y-%m')`, label: 'Month', order: 'k ASC' },
      week: { key: `DATE_FORMAT(DATE_SUB(r.close_date, INTERVAL WEEKDAY(r.close_date) DAY), '%Y-%m-%d')`, label: 'Week beginning', order: 'k ASC' },
      sales: {
        key: `COALESCE((SELECT a.display_name FROM ro_assignments a
                WHERE a.ro_id = r.id AND a.position_key = 'sales' LIMIT 1), 'Unassigned')`,
        label: 'Salesperson', order: 'total_cents DESC'
      },
      type: { key: PAY_TYPE, label: 'Pay type', order: 'total_cents DESC' }
    };
    const cut = CUTS[q.cut ?? 'month'] ?? CUTS.month;

    const rows = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT ${cut.key} AS k,
             COUNT(*) AS files,
             SUM(r.amount_cents) AS total_cents,
             SUM(IF(r.insurer_client_id IS NULL, 0, r.amount_cents)) AS insurance_cents,
             /* Cash-pay is retail only now; wholesale is its own column, so the
                three add up to the total instead of hiding dealer work in cash. */
             SUM(IF(r.insurer_client_id IS NULL AND NOT ${IS_WHOLESALE}, r.amount_cents, 0)) AS cash_cents,
             SUM(IF(r.insurer_client_id IS NULL AND ${IS_WHOLESALE}, r.amount_cents, 0)) AS wholesale_cents,
             SUM(IF(r.paid = 0, r.amount_cents, 0)) AS unpaid_cents,
             SUM(IF(r.paid = 0, 1, 0)) AS unpaid_files,
             ROUND(AVG(GREATEST(DATEDIFF(COALESCE(r.delivered_at, r.closed_at, r.close_date), DATE(r.opened_at)) - r.voided_days, 0))) AS avg_days,
             ROUND(AVG(IF(r.paid = 0,
               GREATEST(DATEDIFF(NOW(), COALESCE(r.closed_at, r.close_date)), 0), NULL))) AS avg_ar_days
      FROM repair_orders r
      WHERE r.close_date IS NOT NULL AND r.voided_at IS NULL
        AND r.close_date >= ? AND r.close_date <= ?
      GROUP BY k
      ORDER BY ${cut.order}
    `, [from, to]);

    const sum = (f: string) => rows.reduce((n, r) => n + Number(r[f] ?? 0), 0);

    return {
      cut: q.cut ?? 'month',
      cutLabel: cut.label,
      from, to,
      rows,
      total: {
        files: sum('files'),
        totalCents: sum('total_cents'),
        insuranceCents: sum('insurance_cents'),
        cashCents: sum('cash_cents'),
        wholesaleCents: sum('wholesale_cents'),
        unpaidCents: sum('unpaid_cents'),
        unpaidFiles: sum('unpaid_files')
      },
      cuts: [
        { key: 'month', label: 'By month' },
        { key: 'week', label: 'By week' },
        { key: 'sales', label: 'By salesperson' },
        { key: 'type', label: 'Insurance vs cash-pay' }
      ]
    };
  });

  /**
   * Every live sublet line in the shop, for the list under the board. The lane
   * says where the car is; this says what is owed and to whom. Invoiced lines
   * drop off — they are the accounting side's business, not the chase list's.
   */
  app.get('/api/sublets', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!requireFeature(ctx, 'board', reply)) return;

    const rows = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT sb.id, sb.ro_id, sb.service, sb.vendor, sb.state, sb.out_at, sb.back_at,
             sb.cost_cents, sb.po_number,
             r.ro_number, s.label AS status_label, s.lane_key,
             TRIM(CONCAT(COALESCE(v.year,''), ' ', COALESCE(v.make,''), ' ', COALESCE(v.model,''))) AS vehicle,
             v.color AS colour
      FROM sublets sb
      JOIN repair_orders r ON r.id = sb.ro_id
      LEFT JOIN statuses s ON s.slot_id = r.status_slot
      LEFT JOIN vehicles v ON v.id = r.vehicle_id
      WHERE sb.state <> 'invoiced'
        AND r.voided_at IS NULL AND r.close_date IS NULL
      ORDER BY FIELD(sb.state, 'scheduled', 'out', 'returned'), sb.out_at IS NULL DESC, sb.out_at ASC
    `);

    return {
      rows: rows.map(r => scrubMoney(r, ctx.caps)),
      needed: rows.filter(r => r.state === 'scheduled').length,
      noVendor: rows.filter(r => !r.vendor).length,
      out: rows.filter(r => r.state === 'out').length
    };
  });
}

/** What stops a close. The approval amount is the hard one; the other two catch a file being closed while money is still going out. */
function blockersFor(ro: RowDataPacket): Array<{ what: string; where: string }> {
  const out: Array<{ what: string; where: string }> = [];
  if (!Number(ro.amount_cents)) {
    out.push({ what: 'No approval amount on the file.', where: 'Money block' });
  }
  const parts = Number(ro.parts_open ?? 0);
  if (parts) {
    out.push({
      what: `${parts} parts line${parts === 1 ? '' : 's'} still on order.`,
      where: 'Parts screen'
    });
  }
  const sub = Number(ro.sublets_open ?? 0);
  if (sub) {
    out.push({
      what: `${sub} sublet${sub === 1 ? '' : 's'} not returned.`,
      where: 'Sublet block on the file'
    });
  }
  return out;
}

/**
 * The labor the close-out sheet sent with the close. Same shape the close-out
 * endpoints take; kept here so closing is one request rather than two.
 */
function closeoutEntries(body: unknown): LaborEntry[] {
  const raw = (body as { labor?: unknown[] }).labor;
  if (!Array.isArray(raw)) return [];
  const out: LaborEntry[] = [];
  for (const r of raw as Array<Record<string, unknown>>) {
    const trade = String(r.positionKey ?? '') as Trade;
    if (!(LABOR_TRADES as readonly string[]).includes(trade)) continue;
    const basis = String(r.basis ?? 'hours') as Basis;
    if (!['hours', 'flat', 'ems', 'pct'].includes(basis)) continue;
    const e: LaborEntry = {
      positionKey: trade,
      basis,
      hours: Math.max(0, Number(r.hours) || 0),
      rateCents: Math.max(0, Math.round(Number(r.rateCents) || 0)),
      ratePct: Math.max(0, Math.min(100, Number(r.ratePct) || 0)),
      pctAfterCosts: r.pctAfterCosts === true,
      costCents: 0,
      userId: r.userId == null ? null : Number(r.userId),
      displayName: r.displayName == null ? null : String(r.displayName)
    };
    e.costCents = basis === 'pct' ? 0 : priceEntry(e);
    out.push(e);
  }
  return out;
}

/** Default the modal to the delivery date if there is one, otherwise today. */function suggestDate(ro: RowDataPacket): string {
  if (ro.delivered_at) return String(ro.delivered_at).slice(0, 10);
  return new Date().toISOString().slice(0, 10);
}
