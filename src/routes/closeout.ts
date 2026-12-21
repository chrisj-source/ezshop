import { FastifyInstance } from 'fastify';
import { RowDataPacket } from 'mysql2/promise';
import { tq, tqOne, texec } from '../db/tenant';
import { requireCompany, requireFeature } from '../middleware/context';
import {
  Basis, LABOR_TRADES, LaborEntry, RENTAL_PROVIDERS, Trade, TRADE_LABEL,
  assignmentsFor, emsHoursFor, fileFor, laborFor, priceEntry, keepFlaggedShare, profitFor, writeProfit,
  ratesFor, suggestLabor
} from '../lib/profit';
import { paidCommission, reconcile, shopFeePct } from '../lib/pay';
import { audit } from '../lib/audit';
import { actorFrom } from './audit';

/**
 * The close-out sheet, and the two things on the file that have to be settled
 * before it means anything.
 *
 * Every figure here is owner and accounting only — `viewPayPlans`. That is not a
 * matter of hiding controls: the endpoints refuse, and the arithmetic happens on
 * the server, so a browser that should not have these numbers never receives the
 * pieces they are made of.
 *
 * Deductible and rental are edited on the file rather than at close. A car is in
 * the shop for a fortnight; whether the customer is paying their deductible is
 * known long before anybody clicks Close, and pretending otherwise means the
 * close-out sheet asks questions the desk already answered.
 */
export async function registerCloseout(app: FastifyInstance): Promise<void> {

  function parseEntries(body: unknown): LaborEntry[] {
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
      /* A share is priced against the whole file, so profitFor works it out.
         Everything else is settled here. */
      e.costCents = basis === 'pct' ? 0 : priceEntry(e);
      out.push(e);
    }
    return out;
  }

  /* ------------------------------------------------------- the sheet itself */

  /**
   * What the close-out sheet should show. Rows come from the assignments, on each
   * tech's own basis and rate, with hours pulled from the estimate where the
   * import brought any over. Anything already saved wins over the suggestion.
   */
  app.get('/api/ro/:id/closeout', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.viewPayPlans) {
      return reply.code(403).send({ error: 'Close-out figures are the owner’s and accounting’s.' });
    }
    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;

    const f = await fileFor(cid, id);
    if (!f) return reply.code(404).send({ error: 'No such repair order' });

    const entries = await suggestLabor(cid, id);

    /* What was already flagged on the floor. The sheet says so on the row, so
       the desk can see the figure came from the shop rather than from here. */
    const flags = new Map<string, { at: string; by: string | null; partial: boolean }>();
    for (const r of await tq<RowDataPacket[]>(cid,
      'SELECT position_key, flagged_at, flagged_by_name, partial FROM ro_labour WHERE ro_id = ?', [id])) {
      if (r.flagged_at) {
        flags.set(String(r.position_key), {
          at: String(r.flagged_at), by: r.flagged_by_name ?? null, partial: !!Number(r.partial)
        });
      }
    }
    const profit = await profitFor(cid, id, entries);
    const assigned = await assignmentsFor(cid, id);
    const rates = await ratesFor(cid, assigned.map(a => a.userId).filter((n): n is number => n !== null));
    const ems = await emsHoursFor(cid, id);

    const sales = assigned.find(a => a.positionKey === 'sales');

    return {
      roNumber: f.ro_number,
      approvalCents: Number(f.amount_cents),
      /* What a percentage runs off, sent so the sheet can price a percentage
         row as the desk types instead of waiting for the server. */
      partsCostCents: Number(f.parts_cost_cents),
      totalLoss: !!f.total_loss_at,
      /* Editable at close: the rental price and nothing else about the rental. */
      rental: {
        provider: f.rental_provider,
        covered: !!f.rental_covered,
        costCents: Number(f.rental_cost_cents)
      },
      deductible: {
        cents: Number(f.deductible_cents),
        collect: !!f.deductible_collect,
        chargeCents: Number(f.deductible_charge_cents)
      },
      materialsFlatCents: Number(f.materials_flat_cents),
      sales: sales ? {
        name: sales.name,
        payable: !!f.commission_payable
      } : null,
      labor: entries.map(e => ({
        ...e,
        label: TRADE_LABEL[e.positionKey],
        /* PDR has always been able to take a share of the job. Any trade can
           now, because a tech pay plan prices body or paint as a percentage —
           so the sheet offers it wherever the flag or the plan says so, rather
           than dropping the row back to hours and showing zero. */
        canPct: e.positionKey === 'pdr' || e.basis === 'pct',
        isPdr: e.positionKey === 'pdr',
        flaggedAt: flags.get(e.positionKey)?.at ?? null,
        flaggedBy: flags.get(e.positionKey)?.by ?? null,
        flaggedPartial: flags.get(e.positionKey)?.partial ?? false,
        rateOnFile: e.userId ? (rates.get(e.userId)?.rateCents ?? 0) : 0,
        ratePctOnFile: e.userId ? (rates.get(e.userId)?.ratePct ?? 0) : 0,
        emsHours: ems[e.positionKey] ?? 0
      })),
      profit,
      canClose: ctx.caps.closeRepairOrders
    };
  });

  /**
   * Recalculate without saving. The sheet asks for this as the desk types, so the
   * profit that appears is the server's answer and not the browser's.
   */
  app.post('/api/ro/:id/closeout/preview', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.viewPayPlans) return reply.code(403).send({ error: 'Not permitted' });

    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;
    const b = req.body as { materialsFlatCents?: number; rentalCostCents?: number };

    /* The two figures the sheet may change: the rental price, and the materials
       figure where there are no paint hours to work from. */
    if (b.rentalCostCents !== undefined) {
      await texec(cid, 'UPDATE repair_orders SET rental_cost_cents = ? WHERE id = ?',
        [Math.max(0, Math.round(Number(b.rentalCostCents) || 0)), id]);
    }
    if (b.materialsFlatCents !== undefined) {
      await texec(cid, 'UPDATE repair_orders SET materials_flat_cents = ? WHERE id = ?',
        [Math.max(0, Math.round(Number(b.materialsFlatCents) || 0)), id]);
    }

    const entries = parseEntries(req.body);
    await keepFlaggedShare(cid, id, entries);
    const profit = await profitFor(cid, id, entries);
    if (!profit) return reply.code(404).send({ error: 'No such repair order' });
    return { profit, labor: entries };
  });

  /** Read back what a closed file settled at. */
  app.get('/api/ro/:id/profit', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.viewPayPlans) return reply.code(403).send({ error: 'Not permitted' });

    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;

    const settled = await tqOne<RowDataPacket>(cid,
      'SELECT * FROM ro_profit WHERE ro_id = ?', [id]);
    const entries = await laborFor(cid, id);
    /* Recomputed alongside the settled figure: if a rate changed since, the two
       will differ, and that difference is worth seeing rather than hiding. */
    const now = await profitFor(cid, id, entries);

    return { settled, labor: entries, current: now };
  });

  /**
   * The close-out sheet again, for a file that is already closed. Labor is what
   * was saved at the close (ro_labour, on the rates it was settled on); the cost
   * lines are the file as it stands now, so a sublet invoice or parts credit that
   * landed after the close shows on the paper. Where a settled figure was kept
   * and differs, the sheet says so rather than picking one quietly.
   */
  app.get('/api/ro/:id/closeout/sheet', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.viewPayPlans) {
      return reply.code(403).send({ error: 'Close-out figures are the owner’s and accounting’s.' });
    }
    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;

    const ro = await tqOne<RowDataPacket>(cid, `
      SELECT r.ro_number, r.close_date, r.closed_by, r.paid, r.total_loss_at, r.cancelled_at,
             r.parts_cost_cents, c.name AS customer_name, v.year, v.make, v.model
        FROM repair_orders r
        LEFT JOIN clients c ON c.id = r.client_id
        LEFT JOIN vehicles v ON v.id = r.vehicle_id
       WHERE r.id = ?`, [id]);
    if (!ro) return reply.code(404).send({ error: 'No such repair order' });
    if (!ro.close_date) return reply.code(400).send({ error: `RO ${ro.ro_number} is not closed.` });

    /* Who closed it: the close's own audit row carries the name as it was. */
    const by = await tqOne<RowDataPacket>(cid, `
      SELECT user_name FROM audit_log
       WHERE entity = 'repair_order' AND entity_id = ? AND action = 'close'
       ORDER BY id DESC LIMIT 1`, [id]);
    const byStaff = !by && ro.closed_by ? await tqOne<RowDataPacket>(cid,
      'SELECT display_name FROM staff WHERE user_id = ?', [ro.closed_by]) : null;

    const entries = await laborFor(cid, id);
    const profit = await profitFor(cid, id, entries);
    if (!profit) return reply.code(404).send({ error: 'No such repair order' });
    const settled = await tqOne<RowDataPacket>(cid,
      'SELECT profit_cents, settled_at FROM ro_profit WHERE ro_id = ?', [id]);

    await audit(cid, actorFrom(req), {
      entity: 'ro', entityId: id, roId: id, action: 'closeout_reprinted', area: 'Money',
      label: `Close-out sheet reprinted — RO ${ro.ro_number}`
    });

    const lineFor = (key: string) => profit.lines.find(l => l.key === key);
    return {
      roNumber: ro.ro_number,
      vehicle: [ro.year, ro.make, ro.model].filter(Boolean).join(' '),
      customer: ro.customer_name ?? '',
      closeDate: String(ro.close_date).slice(0, 10),
      closedBy: by?.user_name ?? byStaff?.display_name ?? null,
      paid: !!Number(ro.paid),
      totalLoss: !!ro.total_loss_at,
      cancelled: !!ro.cancelled_at,
      approvalCents: profit.approvalCents,
      partsCostCents: Number(ro.parts_cost_cents) || 0,
      labor: entries.map(e => ({
        ...e,
        label: TRADE_LABEL[e.positionKey],
        /* A share is priced against the whole file, so its cost is the profit
           line's; everything else is the figure saved on the row. */
        printCents: e.basis === 'pct' ? (lineFor(e.positionKey)?.cents ?? e.costCents) : e.costCents
      })),
      profit,
      settled: settled ? {
        profitCents: Number(settled.profit_cents),
        at: String(settled.settled_at)
      } : null
    };
  });

  /* ------------------------------------------- the file: deductible, rental */

  /**
   * The deductible. The shop's own call, not the insurer's — they may write a
   * $1,000 deductible and the shop collect $500 of it. What is not collected is
   * given away, and it comes off the profit and off the commission base, which is
   * why saving it settles the pay ledger behind it.
   */
  app.patch('/api/ro/:id/deductible', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!requireFeature(ctx, 'board', reply)) return;
    if (!ctx.caps.editRepairOrders) return reply.code(403).send({ error: 'Not permitted' });

    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;
    const b = req.body as { cents?: number; collect?: boolean; chargeCents?: number };

    const owed = Math.max(0, Math.round(Number(b.cents) || 0));
    const collect = b.collect !== false;
    let charge = Math.max(0, Math.round(Number(b.chargeCents) || 0));
    if (!collect) charge = 0;
    if (charge > owed) {
      return reply.code(400).send({ error: 'Charging more than the deductible is not a deductible.' });
    }

    await texec(cid, `
      UPDATE repair_orders
      SET deductible_cents = ?, deductible_collect = ?, deductible_charge_cents = ?
      WHERE id = ?`, [owed, collect ? 1 : 0, charge, id]);

    const given = collect ? owed - charge : owed;
    await texec(cid,
      `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
      [id, collect
        ? `Deductible ${money(owed)}, charging ${money(charge)}.` +
          (given > 0 ? ` ${money(given)} not collected.` : ' Collecting all of it.')
        : `Deductible ${money(owed)}, not collecting any of it.`,
       ctx.user.id, ctx.user.name]);

    /* Anything given away narrows the commission base, so the ledger follows. */
    await reconcile(cid, id, `deductible changed by ${ctx.user.name}`).catch(e => req.log.error(e));

    return { ok: true, givenCents: given };
  });

  /**
   * The rental. Provider and coverage are decided here and nowhere else; at close
   * only the price can be touched. A covered rental is reimbursed, so the shop
   * carries none of it in the profit — but there is money to chase, which is what
   * the coverage flag is for.
   */
  app.patch('/api/ro/:id/rental', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!requireFeature(ctx, 'board', reply)) return;
    if (!ctx.caps.editRepairOrders) return reply.code(403).send({ error: 'Not permitted' });

    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;
    const b = req.body as { provider?: string | null; covered?: boolean; costCents?: number };

    const provider = b.provider === null || b.provider === '' ? null : String(b.provider);
    if (provider && !RENTAL_PROVIDERS.includes(provider)) {
      return reply.code(400).send({ error: 'Unknown rental provider.' });
    }
    /* A shop loaner is the shop's own cost. There is nobody to reimburse it. */
    const covered = provider === 'Loaner' ? false : b.covered === true;
    const cost = Math.max(0, Math.round(Number(b.costCents) || 0));

    await texec(cid, `
      UPDATE repair_orders
      SET rental_provider = ?, rental_covered = ?, rental_cost_cents = ?
      WHERE id = ?`, [provider, covered ? 1 : 0, cost, id]);

    await texec(cid,
      `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
      [id, provider
        ? `Rental: ${provider}, ${covered ? 'covered' : 'not covered'}, ${money(cost)}.`
        : 'Rental cleared off the file.',
       ctx.user.id, ctx.user.name]);

    /* An uncovered rental comes out of the commission base. */
    await reconcile(cid, id, `rental changed by ${ctx.user.name}`).catch(e => req.log.error(e));

    return { ok: true, providers: RENTAL_PROVIDERS, carriedCents: covered ? 0 : cost };
  });

  /**
   * Whether the commission is payable on this file. Marked on the sales pay side,
   * not at close: off for a house deal, a re-write someone else closed, or a car
   * nobody earns on. The close-out sheet reads this mark and leaves the sales pay
   * line out entirely when it is off.
   */
  app.patch('/api/ro/:id/commission-payable', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.editPayPlans) return reply.code(403).send({ error: 'Not permitted' });

    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;
    const payable = (req.body as { payable?: boolean }).payable !== false;

    await texec(cid, 'UPDATE repair_orders SET commission_payable = ? WHERE id = ?',
      [payable ? 1 : 0, id]);
    await texec(cid,
      `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
      [id, payable ? 'Commission payable on this file.' : 'No commission on this file.',
       ctx.user.id, ctx.user.name]);
    await texec(cid,
      `INSERT INTO audit_log (user_id, user_name, entity, entity_id, action, detail)
       VALUES (?, ?, 'repair_order', ?, 'commission_payable', ?)`,
      [ctx.user.id, ctx.user.name, id, JSON.stringify({ payable })]);

    await reconcile(cid, id, `commission ${payable ? 'marked payable' : 'turned off'} by ${ctx.user.name}`)
      .catch(e => req.log.error(e));

    return { ok: true, payable };
  });

  /** The shop fee on one job. The percentage itself is the shop's. */
  app.patch('/api/ro/:id/shop-fee', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.editPayPlans) return reply.code(403).send({ error: 'Not permitted' });
    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;
    const on = (req.body as { on?: unknown } | null)?.on;
    if (typeof on !== 'boolean') return reply.code(400).send({ error: 'Say on or off.' });

    const ro = await tqOne<RowDataPacket>(cid, 'SELECT close_date FROM repair_orders WHERE id = ?', [id]);
    if (!ro) return reply.code(404).send({ error: 'No such repair order' });
    const pct = await shopFeePct(cid);
    /* A closed job holds its own percentage. Switched on, it takes today's. */
    await texec(cid, 'UPDATE repair_orders SET shop_fee_on = ?, shop_fee_pct = IF(? = 1 AND close_date IS NOT NULL, ?, shop_fee_pct) WHERE id = ?',
      [on ? 1 : 0, on ? 1 : 0, pct, id]);
    await texec(cid,
      `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
      [id, on ? 'Shop fee turned on for this job.' : 'Shop fee turned off for this job.', ctx.user.id, ctx.user.name]);
    await texec(cid,
      `INSERT INTO audit_log (user_id, user_name, entity, entity_id, action, detail)
       VALUES (?, ?, 'repair_order', ?, 'shop_fee', ?)`,
      [ctx.user.id, ctx.user.name, id, JSON.stringify({ on, pct })]);

    await reconcile(cid, id, `shop fee turned ${on ? 'on' : 'off'} by ${ctx.user.name}`);
    if (ro.close_date) await writeProfit(cid, id, await laborFor(cid, id), ctx.user.id).catch(e => req.log.error(e));
    return { ok: true, on, alreadyPaid: !!(await paidCommission(cid, id)) };
  });

  /* --------------------------------------------------- rates on the person */

  /** What each tech is on. Owner and accounting; it is pay. */
  app.get('/api/staff/rates', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.viewPayPlans) return reply.code(403).send({ error: 'Not permitted' });

    const plans = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT user_id, job_type, basis, pct_paint, pct_nopaint, rate_cents
        FROM staff_pay_plans`);
    const byUser = new Map<number, unknown[]>();
    for (const p of plans) {
      const list = byUser.get(Number(p.user_id)) ?? [];
      list.push({
        jobType: p.job_type, basis: p.basis,
        pctPaint: Number(p.pct_paint), pctNoPaint: Number(p.pct_nopaint),
        rateCents: Number(p.rate_cents)
      });
      byUser.set(Number(p.user_id), list);
    }

    const rows = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT s.user_id, s.display_name, s.position_key, s.pay_basis, s.rate_cents, s.rate_pct,
             p.label AS position_label
      FROM staff s
      LEFT JOIN positions p ON p.position_key = s.position_key
      WHERE s.active = 1
      ORDER BY p.sort_order, s.display_name`);

    const mat = await tqOne<RowDataPacket & { setting_value: string }>(ctx.company!.id,
      "SELECT setting_value FROM shop_settings WHERE setting_key = 'materials_rate_cents'");

    return {
      staff: rows.map(r => ({
        userId: r.user_id,
        name: r.display_name,
        positionKey: r.position_key,
        positionLabel: r.position_label,
        basis: r.pay_basis,
        rateCents: Number(r.rate_cents),
        ratePct: Number(r.rate_pct),
        plans: byUser.get(Number(r.user_id)) ?? [],
        /* A share is PDR only. Everyone else is hours or a flat rate per car. */
        canPct: r.position_key === 'pdr'
      })),
      materialsRateCents: Number(mat?.setting_value ?? 4200),
      canEdit: ctx.caps.editPayPlans
    };
  });

  app.patch('/api/staff/:userId/rate', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.editPayPlans) return reply.code(403).send({ error: 'Not permitted' });

    const userId = Number((req.params as { userId: string }).userId);
    const cid = ctx.company!.id;
    const b = req.body as { basis?: string; rateCents?: number; ratePct?: number };

    const who = await tqOne<RowDataPacket & { display_name: string; position_key: string | null }>(
      cid, 'SELECT display_name, position_key FROM staff WHERE user_id = ?', [userId]);
    if (!who) return reply.code(404).send({ error: 'Nobody by that id.' });

    let basis = ['hourly', 'flat', 'pct'].includes(String(b.basis)) ? String(b.basis) : 'hourly';
    if (basis === 'pct' && who.position_key !== 'pdr') {
      return reply.code(400).send({ error: 'A share of the job is PDR only.' });
    }

    const cents = Math.max(0, Math.round(Number(b.rateCents) || 0));
    const pct = Math.max(0, Math.min(100, Number(b.ratePct) || 0));

    await texec(cid,
      'UPDATE staff SET pay_basis = ?, rate_cents = ?, rate_pct = ? WHERE user_id = ?',
      [basis, cents, pct, userId]);
    await texec(cid,
      `INSERT INTO audit_log (user_id, user_name, entity, entity_id, action, detail)
       VALUES (?, ?, 'staff', ?, 'rate', ?)`,
      [ctx.user.id, ctx.user.name, userId,
       JSON.stringify({ who: who.display_name, basis, cents, pct })]);

    /* Rates only reprice files that have not been closed out; a settled sheet
       keeps the rate it was settled on. */
    return {
      ok: true,
      note: 'Saved. Files already closed keep the rate they were settled on.'
    };
  });

  app.patch('/api/shop/materials-rate', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.editPayPlans) return reply.code(403).send({ error: 'Not permitted' });

    const cents = Math.max(0, Math.round(Number((req.body as { cents?: number }).cents) || 0));
    await texec(ctx.company!.id, `
      INSERT INTO shop_settings (setting_key, setting_value) VALUES ('materials_rate_cents', ?)
      ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`, [String(cents)]);
    return { ok: true, cents };
  });
}

function money(cents: number): string {
  return '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
