import { DOC_MARK } from '../lib/docsend';
import { feesFor } from '../lib/endfees';
import { FastifyInstance } from 'fastify';
import { PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { texec, tq, tqOne, withTenantTx } from '../db/tenant';
import { requireCompany, requireFeature, Ctx } from '../middleware/context';
import { mayMoveTo, scrubMoney } from '../permissions';
import { notify } from '../notify';
import { fireTrigger, correctTrigger, isPreApproval, reconcile, paidCommission, decideReview, shopFeePct } from '../lib/pay';
import { SCHEDULED_SLOT } from '../lib/coming';
import { approveWaiting, denyWaiting, isWaiting } from '../lib/approval';
import { payPlanEditors, roSplits, splitError, splitColumns, tellAdded, warnNoPlan } from '../lib/splits';
import { referralFor } from '../lib/referrals';

import { audit, auditIn } from '../lib/audit';
import { actorFrom } from './audit';
import { refuseEmail } from '../lib/suppression';
import { scrubCustomer } from '../permissions';
import { clearMentionsFor, openMentions, raiseMentions, taggablePeople } from '../lib/mentions';
import { consentMark } from '../lib/consent';
import { statusText } from '../lib/sms-status';
import { surveysFor } from '../lib/survey';

/** Anything that stops this file being closed. Empty means it can be. */
function closeBlockers(
  ro: RowDataPacket,
  parts: RowDataPacket[],
  sublets: RowDataPacket[]
): Array<{ what: string; where: string }> {
  const out: Array<{ what: string; where: string }> = [];
  if (!Number(ro.amount_cents)) {
    out.push({ what: 'No approval amount on the file.', where: 'Money block' });
  }
  const onOrder = parts.filter(p => ['ordered', 'partial', 'backordered'].includes(String(p.state))).length;
  if (onOrder) {
    out.push({
      what: `${onOrder} parts line${onOrder === 1 ? '' : 's'} still on order.`,
      where: 'Parts block'
    });
  }
  const outAt = sublets.filter(s => ['scheduled', 'out'].includes(String(s.state))).length;
  if (outAt) {
    out.push({
      what: `${outAt} sublet${outAt === 1 ? '' : 's'} not returned.`,
      where: 'Sublet block'
    });
  }
  return out;
}

export async function registerRepairOrders(app: FastifyInstance): Promise<void> {

  /** One repair order, everything the drawer shows. */
  app.get('/api/ro/:id', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;

    if (!await mayTouch(ctx, id)) return reply.code(403).send({ error: 'Not your file' });

    const ro = await tqOne<RowDataPacket>(cid, `
      SELECT r.*, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
             c.address AS customer_addr, c.city AS customer_city,
             c.state AS customer_state, c.zip AS customer_zip,
             c.kind AS customer_kind,
             ins.name AS insurer_name,
             v.vin, v.year, v.make, v.model, v.color, v.plate, v.plate_state, v.mileage,
             s.label AS status_label, s.customer_label, s.group_id, s.lane_key, s.kind AS status_kind,
             g.label AS group_label
      FROM repair_orders r
      LEFT JOIN clients c   ON c.id = r.client_id
      LEFT JOIN clients ins ON ins.id = r.insurer_client_id
      LEFT JOIN vehicles v  ON v.id = r.vehicle_id
      LEFT JOIN statuses s  ON s.slot_id = r.status_slot
      LEFT JOIN status_groups g ON g.group_id = s.group_id
      WHERE r.id = ?`, [id]);

    if (!ro) return reply.code(404).send({ error: 'No such repair order' });

    const [assigned, notes, history, promises, supplements, sublets, parts, docs, voids, insurers] = await Promise.all([
      tq<RowDataPacket[]>(cid, `SELECT position_key, user_id, display_name, assigned_at FROM ro_assignments WHERE ro_id = ?`, [id]),
      tq<RowDataPacket[]>(cid, `
        SELECT n.id, n.kind, n.body, n.user_name, n.created_at, n.internal
          FROM ro_notes n
         WHERE n.ro_id = ?
           /* An internal note is readable three ways and no others: the
              capability, its own author, or a tag in that one note. Everybody
              else is shown NOTHING — the row never leaves the server, so there
              is no placeholder to notice and no count to infer. */
           AND (n.internal = 0 OR ? = 1 OR n.user_id = ?
                OR EXISTS (SELECT 1 FROM ro_mentions m
                            WHERE m.note_id = n.id AND m.user_id = ?))
         ORDER BY n.created_at DESC, n.id DESC`,
        [id, ctx.caps.viewInternalNotes ? 1 : 0, ctx.user.id, ctx.user.id]),
      tq<RowDataPacket[]>(cid, `SELECT id, from_slot, to_slot, from_label, to_label, lane_changed, reason, is_rework, user_name, created_at
                                FROM ro_status_history WHERE ro_id = ? ORDER BY created_at DESC, id DESC`, [id]),
      tq<RowDataPacket[]>(cid, `SELECT id, body, done, created_at FROM ro_promises WHERE ro_id = ? ORDER BY id`, [id]),
      tq<RowDataPacket[]>(cid, `SELECT id, seq, state, block_level, requested_cents, approved_cents, held_total_cents, sent_at, decided_at, note
                                FROM supplements WHERE ro_id = ? ORDER BY seq`, [id]),
      tq<RowDataPacket[]>(cid, `SELECT id, service, vendor, state, out_at, back_at, cost_cents, po_number FROM sublets WHERE ro_id = ? ORDER BY id`, [id]),
      tq<RowDataPacket[]>(cid, `SELECT p.id, p.description, p.part_number, p.part_type, p.qty, p.qty_received,
                                       p.price_cents, p.state, p.gating, p.ordered_at, p.eta, p.received_at, p.note,
                                       v.name AS vendor_name
                                FROM parts_lines p LEFT JOIN vendors v ON v.id = p.vendor_id
                                WHERE p.ro_id = ? ORDER BY p.id`, [id]),
      tq<RowDataPacket[]>(cid, `SELECT id, doc_type, label, ${DOC_MARK}, mime_type, size_bytes, is_money_doc,
                                       is_image, is_pdf, thumb_state, rotation, page_count,
                                       width, height, thumb_key IS NOT NULL AS has_thumb,
                                       uploaded_name, created_at
                                FROM documents WHERE ro_id = ? AND deleted_at IS NULL
                                ORDER BY is_image DESC, is_pdf DESC, created_at, id`, [id]),
      tq<RowDataPacket[]>(cid, `SELECT id, ro_number, reason, note, status_slot, parts_cancelled, parts_flagged,
                                       voided_at, voided_by_name, reopened_at, reopened_by_name, reopened_number
                                FROM ro_voids WHERE ro_id = ? ORDER BY id DESC`, [id]),
      tq<RowDataPacket[]>(cid, `SELECT id, name FROM clients
                                WHERE kind = 'insurance' AND active = 1 ORDER BY name`)
    ]);

    /* A wholesale file is moved between accounts by picking one, never by
       typing a name. The current account is included even if it has since been
       deactivated, so the picker can show what the file is on. */
    const accounts = ro.customer_kind === 'wholesale' && ctx.caps.editRepairOrders
      ? await tq<RowDataPacket[]>(cid,
          `SELECT id, name FROM clients
            WHERE kind = 'wholesale' AND (active = 1 OR id = ?) ORDER BY name`, [ro.client_id])
      : [];

    const assignedMap: Record<string, { userId: number | null; name: string | null }> = {};
    for (const a of assigned) {
      assignedMap[a.position_key as string] = { userId: a.user_id as number | null, name: a.display_name as string | null };
    }

    const shopFee = ctx.caps.editPayPlans ? {
      on: !!Number(ro.shop_fee_on), shopPct: await shopFeePct(cid),
      closedPct: ro.shop_fee_pct === null ? null : Number(ro.shop_fee_pct)
    } : null;
    /* Shop business: nobody else is told there is a fee. */
    delete (ro as Record<string, unknown>).shop_fee_on;
    delete (ro as Record<string, unknown>).shop_fee_pct;

    return {
      shopFee,
      /* Two gates: what it costs, and where the customer lives. Different
         questions, different capabilities. */
      ro: scrubCustomer(scrubMoney(ro as Record<string, unknown>, ctx.caps), ctx.caps),
      assigned: assignedMap,
      /* The notes block is one permission covering both lists: notes and status
         history are the same running record, and splitting them would let a
         role read half a conversation. */
      notes: ctx.caps.viewNotes ? notes : [],
      history: ctx.caps.viewNotes ? history : [],
      canReadNotes: ctx.caps.viewNotes,
      canAddNotes: ctx.caps.addNotes,
      canReadInternalNotes: ctx.caps.viewInternalNotes,
      /* Who is still waiting on an answer here, and for how long. */
      mentions: await openMentions(cid, id),
      /**
       * Whether this number may be texted, and why not when it may not.
       *
       * A mark, deliberately not a block: SMS is not built yet, and when it is
       * this is what it inherits. In the meantime the honest thing is to tell
       * whoever has the file open that this number cannot be texted, and let
       * them pick up the phone.
       *
       * The narrow case worth knowing about: consent from a website booking
       * covers the repair and lapses when the car is delivered, so a delivered
       * file shows the mark even though it did not while the work was on.
       */
      consent: await consentMark(cid, ro.customer_phone as string | null, id),
      /**
       * Every movement booked on this car: drop, pick up, return, out to
       * sublet. Shown in the drawer so a return can be booked from the file
       * rather than by going to the schedule screen and re-typing the car —
       * which is how a pickup ends up on the wrong vehicle.
       *
       * Cancelled ones are kept and marked rather than hidden: "we moved it"
       * is part of the story of the car.
       */
      movements: await tq<RowDataPacket[]>(cid,
        `SELECT id, kind, starts_at, duration_min, carrier, due_back, note,
                assigned_user_id, cancelled_at, override_note, at_customer, ${ctx.caps.viewCustomerContact ? 'at_address' : 'NULL AS at_address'}
           FROM appointments WHERE ro_id = ?
          ORDER BY starts_at`, [id]).catch(() => []),
      taggable: ctx.caps.addNotes ? await taggablePeople(cid) : [],
      promises,
      /* After the commission is paid, a raised promise locks the amount to owner
         and accounting. Everyone with money access is told it is locked; only
         they see the figures and the decision. */
      /* The sales split. Who is in it is not money; the percentages are part of
         the commission, so they go only to those who can see commission. */
      /* A referred file carries the referral: who sent it, the payee, where the fee stands. */
      referral: await referralFor(cid, 'ro', id, ctx.caps).catch(() => null),
      salesSplit: await (async () => {
        const sp = await roSplits(cid, id);
        const names = sp.length ? await tq<RowDataPacket[]>(cid, 'SELECT user_id, display_name FROM staff WHERE user_id IN (?)', [sp.map(s => s.userId)]).catch(() => []) : [];
        const paid = !!(await tqOne<RowDataPacket>(cid, "SELECT id FROM commission_lines WHERE ro_id = ? AND kind = 'commission' AND paid_at IS NOT NULL LIMIT 1", [id]));
        return {
          people: sp.map(s => ({ seq: s.seq, userId: s.userId, pct: ctx.caps.commissionMoney ? s.pct : null,
            name: names.find(n => Number(n.user_id) === s.userId)?.display_name ?? null })),
          locked: paid && !ctx.caps.editPayPlans,
          canEdit: (ctx.caps.editAssignments && !paid) || ctx.caps.editPayPlans
        };
      })(),
      promiseLocked: ctx.caps.money && !ctx.caps.editPayPlans
        ? !!(await tqOne<RowDataPacket>(cid, 'SELECT id FROM commission_reviews WHERE ro_id = ? LIMIT 1', [id]))
        : false,
      commissionReviews: ctx.caps.editPayPlans
        ? await tq<RowDataPacket[]>(cid, `
            SELECT cr.id, cr.from_cents, cr.to_cents, cr.delta_cents, cr.rate_pct, cr.raised_by_name, cr.raised_at,
                   cr.decision, cr.adjust_cents, cr.decided_by_name, cr.decided_at, cr.note,
                   COALESCE(s.display_name, '') AS sales_name,
                   ROUND(-cr.delta_cents * cr.rate_pct / 100) AS suggest_cents
            FROM commission_reviews cr LEFT JOIN staff s ON s.user_id = cr.user_id
            WHERE cr.ro_id = ? ORDER BY cr.id DESC`, [id]).catch(() => [])
        : [],
      supplements: ctx.caps.money ? supplements : supplements.map(s => scrubMoney(s as Record<string, unknown>, ctx.caps)),
      sublets: sublets.map(s => scrubMoney(s as Record<string, unknown>, ctx.caps)),
      parts: parts.map(p => scrubMoney(p as Record<string, unknown>, ctx.caps)),
      /* Money documents need the money capability; paperwork needs the office.
         Both are absent rather than locked. */
      documents: docs.filter(d =>
        (ctx.caps.money || d.is_money_doc !== 1) &&
        (ctx.caps.viewPaperwork || d.is_pdf !== 1)),
      voids,
      insurers,
      accounts,
      canVoid: ctx.caps.voidRepairOrders,
      canClose: ctx.caps.closeRepairOrders,
      canTotalLoss: ctx.caps.markTotalLoss,
      /* The fee bill on a total loss or cancellation. Money: absent without it. */
      endFees: ctx.caps.money && (ro.total_loss_at || ro.cancelled_at) ? await feesFor(cid, id) : null,
      canPriceEndFees: ctx.caps.markTotalLoss && ctx.caps.money,
      /* Un-closing takes money back off the books and puts the car back on the
         schedule, so it is narrower than closing. */
      canUnclose: ctx.caps.uncloseRepairOrders,
      /* What would stop a close, worked out here so the file shows it rather than
         the close finding out on submit. The approval amount is the hard check;
         parts on order and an unreturned sublet are the two that catch a file
         being closed while money is still going out. */
      closeBlockers: closeBlockers(ro, parts, sublets),
      /* The return survey. Owners only; an empty list for everybody else. */
      returnSurveys: await surveysFor(ctx, { roId: id }),
      canReturn: ctx.caps.returnVehicles
    };
  });

  /**
   * Move a file, optionally with a note. Both land in the activity log, as
   * separate lines, with who and when — that is what the drawer reads back.
   */
  app.post('/api/ro/:id/status', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;
    const { slot, note, reason } = req.body as { slot?: string; note?: string; reason?: string };

    if (!slot && !note) return reply.code(400).send({ error: 'Nothing to save' });
    if (!await mayTouch(ctx, id)) return reply.code(403).send({ error: 'Not your file' });

    const current = await tqOne<RowDataPacket & { status_slot: string | null; lane: string | null; label: string | null; group_id: string | null }>(
      cid, `SELECT r.status_slot, s.lane_key AS lane, s.label, s.group_id
            FROM repair_orders r LEFT JOIN statuses s ON s.slot_id = r.status_slot
            WHERE r.id = ?`, [id]
    );
    if (!current) return reply.code(404).send({ error: 'No such repair order' });

    let target: (RowDataPacket & { slot_id: string; label: string; lane_key: string | null; is_terminal: number; owner_role: string; group_id: string | null }) | null = null;

    if (slot) {
      target = await tqOne(cid,
        `SELECT slot_id, label, lane_key, is_terminal, owner_role, group_id FROM statuses WHERE slot_id = ?`, [slot]);
      if (!target) return reply.code(400).send({ error: 'Unknown status' });

      if (!mayMoveTo(ctx.caps, ctx.positionKeys, target.lane_key)) {
        return reply.code(403).send({ error: 'You cannot move a file into that status.' });
      }
    }

    await applyMove(ctx, id, current, target, note, reason, req.log);

    return { ok: true };
  });

  app.post('/api/ro/:id/notes', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const id = Number((req.params as { id: string }).id);
    const { body } = req.body as { body?: string };
    if (!body || !body.trim()) return reply.code(400).send({ error: 'Note is empty' });
    if (!ctx.caps.addNotes) return reply.code(403).send({ error: 'Not permitted to add notes' });
    if (!await mayTouch(ctx, id)) return reply.code(403).send({ error: 'Not your file' });

    const cid2 = ctx.company!.id;
    const text = body.trim();

    /* "# " at the very front marks the note internal. The space is the whole
       difference between a flag and an RO number: "# call the owner" is
       internal, "#1204 came in on the truck" is an ordinary note. The hash is
       kept in the stored text — it is how the note reads as internal to the
       people who can see it. */
    const internal = /^#\s/.test(text);

    const r = await texec(cid2,
      `INSERT INTO ro_notes (ro_id, kind, body, internal, user_id, user_name)
       VALUES (?, 'note', ?, ?, ?, ?)`,
      [id, text, internal ? 1 : 0, ctx.user.id, ctx.user.name]
    );

    /* Writing IS the answer. Their own open mentions on this file clear before
       any new ones are raised, so replying to a tag and tagging somebody else
       in the same note both work and do not cancel each other out. */
    const cleared = await clearMentionsFor(cid2, id, ctx.user.id, r.insertId);

    const roRow = await tqOne<RowDataPacket>(cid2,
      'SELECT ro_number FROM repair_orders WHERE id = ?', [id]).catch(() => null);

    const tagged = await raiseMentions({
      companyId: cid2, roId: id, noteId: r.insertId, body: text,
      byUserId: ctx.user.id, byUserName: ctx.user.name,
      roNumber: roRow ? String(roRow.ro_number) : null,
      /* A tag on an internal note is what lets that person read it — so it must
         not also put the text in their inbox. In-app only, where the same
         visibility test applies when they open the file. */
      internal
    }).catch(() => []);

    return {
      ok: true, id: r.insertId,
      internal,
      tagged: tagged.map(t => t.name),
      clearedMentions: cleared
    };
  });

  /**
   * Every note on one file as plain text, for pasting into an email or a file.
   *
   * Internal notes are NEVER in it, whoever exports and whatever they can read
   * on the screen: the export leaves the app as a flat block of text that gets
   * forwarded, and nothing about it can enforce who reads it next. It does not
   * say how many were left out either — a withheld count is the same leak as a
   * placeholder in the drawer.
   *
   * Text, not a download: it opens as a plain page, which is what a desk
   * actually does with it — select, copy, paste.
   */
  app.get('/api/ro/:id/notes.txt', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const id = Number((req.params as { id: string }).id);
    if (!ctx.caps.viewNotes) return reply.code(403).send({ error: 'Not permitted to read notes' });
    if (!await mayTouch(ctx, id)) return reply.code(403).send({ error: 'Not your file' });
    const cid = ctx.company!.id;

    const ro = await tqOne<RowDataPacket>(cid, `
      SELECT r.ro_number, c.name AS customer_name,
             v.year, v.make, v.model, v.plate
        FROM repair_orders r
        LEFT JOIN clients c ON c.id = r.client_id
        LEFT JOIN vehicles v ON v.id = r.vehicle_id
       WHERE r.id = ?`, [id]);
    if (!ro) return reply.code(404).send({ error: 'No such repair order' });

    const rows = await tq<RowDataPacket[]>(cid, `
      SELECT kind, body, user_name, created_at
        FROM ro_notes
       WHERE ro_id = ? AND internal = 0
       ORDER BY created_at, id`, [id]);

    const stamp = (d: unknown): string => {
      const t = new Date(String(d).replace(' ', 'T'));
      return isNaN(t.getTime()) ? String(d) : t.toISOString().slice(0, 16).replace('T', ' ');
    };

    const car = [ro.year, ro.make, ro.model].filter(Boolean).join(' ');
    const head = [
      `RO ${ro.ro_number}`,
      ro.customer_name ? String(ro.customer_name) : null,
      car || null,
      ro.plate ? `Plate ${ro.plate}` : null
    ].filter(Boolean).join(' — ');

    const out = [
      head,
      `Notes exported ${stamp(new Date().toISOString())} by ${ctx.user.name}`,
      '',
      ...(rows.length
        ? rows.map(n => `${stamp(n.created_at)}  ${n.user_name || 'System'}` +
            `${n.kind === 'auto' ? ' (automatic)' : ''}\n${String(n.body).trim()}\n`)
        : ['Nothing recorded on this file yet.'])
    ].join('\n');

    /* Notes leaving the app is worth a row every time, so this is `audit` and
       not `auditRead` — the read helper folds repeats inside an hour, which is
       right for opening a screen and wrong for taking a copy. */
    await audit(cid, actorFrom(req), {
      entity: 'ro_notes', entityId: id, roId: id,
      action: 'exported', area: 'Access',
      label: `Notes exported as text — RO ${ro.ro_number}`,
      detail: { notes: rows.length }
    });

    reply.header('content-type', 'text/plain; charset=utf-8');
    reply.header('x-robots-tag', 'noindex');
    return out;
  });

  app.post('/api/ro', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.editRepairOrders) return reply.code(403).send({ error: 'Not permitted' });
    const cid = ctx.company!.id;

    const b = req.body as {
      roNumber: string; customerName?: string; phone?: string; email?: string;
      clientId?: number;
      vin?: string; year?: number; make?: string; model?: string; color?: string; plate?: string;
      insurerName?: string; claimNumber?: string; dateOfLoss?: string;
      repairPath?: 'pdr' | 'conventional' | 'both' | 'undecided';
      roType?: 'repair' | 'wholesale' | 'warranty';
      amountCents?: number; laborHours?: number; targetDays?: number;
    };

    if (!b.roNumber) return reply.code(400).send({ error: 'RO number is required' });

    /* On a wholesale file the account IS the customer — check-in's rule, and the
       desk now follows it. The file is billed to an existing account; it never
       invents a retail client from a typed name. */
    let accountId: number | null = null;
    if (b.roType === 'wholesale') {
      accountId = Number(b.clientId) || null;
      if (!accountId) {
        return reply.code(400).send({
          error: 'Pick the wholesale account this file is billed to.', field: 'clientId'
        });
      }
      const acct = await tqOne<RowDataPacket>(cid,
        `SELECT id FROM clients WHERE id = ? AND kind = 'wholesale' AND active = 1`, [accountId]);
      if (!acct) {
        return reply.code(400).send({
          error: 'That wholesale account is not available. Pick another.', field: 'clientId'
        });
      }
    }

    const dup = await tqOne<RowDataPacket>(cid, 'SELECT id FROM repair_orders WHERE ro_number = ?', [b.roNumber]);
    if (dup) return reply.code(409).send({ error: `RO ${b.roNumber} already exists.` });

    /* An unsubscribed address is refused here rather than accepted and then
       silently never written to. Checked before the transaction opens so the
       file is not half-created. */
    const refused = await refuseEmail(cid, b.email, 'new repair order');
    if (refused) return reply.code(409).send({ error: refused, field: 'email' });

    const id = await withTenantTx(cid, async (c) => {
      let clientId: number | null = accountId;
      if (!clientId && b.customerName) {
        const [r] = await c.query<ResultSetHeader>(
          `INSERT INTO clients (kind, name, phone, email) VALUES ('retail', ?, ?, ?)`,
          [b.customerName, b.phone ?? null, b.email ?? null]
        );
        clientId = r.insertId;
      }

      let vehicleId: number | null = null;
      if (b.vin || b.make) {
        const [r] = await c.query<ResultSetHeader>(
          `INSERT INTO vehicles (client_id, vin, year, make, model, color, plate) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [clientId, b.vin ?? null, b.year ?? null, b.make ?? null, b.model ?? null, b.color ?? null, b.plate ?? null]
        );
        vehicleId = r.insertId;
      }

      let insurerId: number | null = null;
      if (b.insurerName) {
        const [rows] = await c.query<RowDataPacket[]>(
          `SELECT id FROM clients WHERE kind = 'insurance' AND name = ?`, [b.insurerName]
        );
        if (rows.length) insurerId = rows[0].id as number;
        else {
          const [r] = await c.query<ResultSetHeader>(
            `INSERT INTO clients (kind, name) VALUES ('insurance', ?)`, [b.insurerName]
          );
          insurerId = r.insertId;
        }
      }

      const [r] = await c.query<ResultSetHeader>(
        `INSERT INTO repair_orders
           (ro_number, client_id, vehicle_id, insurer_client_id, ro_type, repair_path,
            status_slot, status_since, claim_number, date_of_loss,
            amount_cents, labor_hours, target_days, created_by)
         VALUES (?, ?, ?, ?, ?, ?, 'intake.arrived', NOW(), ?, ?, ?, ?, ?, ?)`,
        [b.roNumber, clientId, vehicleId, insurerId, b.roType ?? 'repair', b.repairPath ?? 'undecided',
         b.claimNumber ?? null, b.dateOfLoss ?? null,
         b.amountCents ?? 0, b.laborHours ?? 0, b.targetDays ?? null, ctx.user.id]
      );

      await c.query(
        `INSERT INTO ro_status_history (ro_id, from_slot, to_slot, to_label, user_id, user_name)
         VALUES (?, NULL, 'intake.arrived', 'Vehicle Arrived', ?, ?)`,
        [r.insertId, ctx.user.id, ctx.user.name]
      );

      return r.insertId;
    });

    /* A new file starts at Vehicle Arrived, so the arrival stamp is true the
       moment it exists — that is what releases a drop fee. */
    await fireTrigger(cid, id, 'arrived', {
      userId: ctx.user.id, userName: ctx.user.name, source: 'auto', note: 'file opened'
    }).catch(e => req.log.error(e));

    return { ok: true, id };
  });

  /**
   * Correct the dates on a file. These are entered after the fact — a car
   * that arrived Friday and got written up Monday, a delivery logged late —
   * so they are editable rather than derived from the status history.
   */
  /** Money and promise fields the counter corrects on the file. */
  /** Promises: what someone told the customer, and whether it was kept. */
  app.post('/api/ro/:id/promises', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const id = Number((req.params as { id: string }).id);
    const { body } = req.body as { body?: string };
    if (!await mayTouch(ctx, id)) return reply.code(403).send({ error: 'Not your file' });
    if (!ctx.caps.addNotes && !ctx.caps.editRepairOrders) return reply.code(403).send({ error: 'Not permitted' });
    if (!body?.trim()) return reply.code(400).send({ error: 'Write what was promised.' });

    const res = await texec(ctx.company!.id,
      'INSERT INTO ro_promises (ro_id, body, created_by) VALUES (?, ?, ?)',
      [id, body.trim().slice(0, 255), ctx.user.id]);

    await texec(ctx.company!.id,
      `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
      [id, `Promised: ${body.trim()}`, ctx.user.id, ctx.user.name]);

    return { ok: true, id: res.insertId };
  });

  app.patch('/api/promises/:id', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const id = Number((req.params as { id: string }).id);
    const { done, body } = req.body as { done?: boolean; body?: string };
    const cid = ctx.company!.id;

    const before = await tqOne<RowDataPacket & { ro_id: number; body: string; done: number }>(
      cid, 'SELECT ro_id, body, done FROM ro_promises WHERE id = ?', [id]);
    if (!before) return reply.code(404).send({ error: 'No such promise' });
    if (!await mayTouch(ctx, before.ro_id)) return reply.code(403).send({ error: 'Not your file' });
    if (!ctx.caps.addNotes && !ctx.caps.editRepairOrders) return reply.code(403).send({ error: 'Not permitted' });

    const sets: string[] = [];
    const vals: unknown[] = [];
    if (done !== undefined) { sets.push('done = ?'); vals.push(done ? 1 : 0); }
    if (body !== undefined) { sets.push('body = ?'); vals.push(body.slice(0, 255)); }
    if (!sets.length) return reply.code(400).send({ error: 'Nothing to change' });

    vals.push(id);
    await texec(cid, `UPDATE ro_promises SET ${sets.join(', ')} WHERE id = ?`, vals);

    if (done !== undefined && (before.done === 1) !== done) {
      await texec(cid,
        `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
        [before.ro_id, `Promise ${done ? 'kept' : 'reopened'}: ${before.body}`,
         ctx.user.id, ctx.user.name]);
    }

    return { ok: true };
  });

  app.delete('/api/promises/:id', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const id = Number((req.params as { id: string }).id);
    const row = await tqOne<RowDataPacket & { ro_id: number }>(ctx.company!.id, 'SELECT ro_id FROM ro_promises WHERE id = ?', [id]);
    if (!row) return { ok: true };
    if (!await mayTouch(ctx, row.ro_id)) return reply.code(403).send({ error: 'Not your file' });
    if (!ctx.caps.addNotes && !ctx.caps.editRepairOrders) return reply.code(403).send({ error: 'Not permitted' });
    await texec(ctx.company!.id, 'DELETE FROM ro_promises WHERE id = ?', [id]);
    return { ok: true };
  });

  /** Approve or turn down a waiting supplement on a car that is already in work. */
  app.post('/api/ro/:id/supplements/:sid/decide', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.money || !ctx.caps.editRepairOrders) return reply.code(403).send({ error: 'Not permitted' });
    const p = req.params as { id: string; sid: string };
    const id = Number(p.id), sid = Number(p.sid), cid = ctx.company!.id;
    const { approved } = (req.body ?? {}) as { approved?: boolean };
    if (typeof approved !== 'boolean') return reply.code(400).send({ error: 'Say whether it was approved.' });
    if (!await mayTouch(ctx, id)) return reply.code(403).send({ error: 'Not your file' });

    const who = { userId: ctx.user.id, userName: ctx.user.name };
    const n = await withTenantTx(cid, c => approved ? approveWaiting(c, id, who, sid) : denyWaiting(c, id, sid, who));
    if (!n) return reply.code(409).send({ error: 'That one is not waiting for approval.' });
    if (approved) await reconcile(cid, id, `supplement approved by ${ctx.user.name}`).catch(e => req.log.error(e));
    return { ok: true };
  });

  app.patch('/api/ro/:id/money', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.money) return reply.code(403).send({ error: 'Not permitted' });

    const id = Number((req.params as { id: string }).id);
    const b = req.body as { amountCents?: number; deductibleCents?: number; laborHours?: number;
      discountCents?: number; shortpayCents?: number };

    const sets: string[] = [];
    const vals: unknown[] = [];
    const notes: string[] = [];
    const dollars = (c: number) => '$' + (c / 100).toLocaleString('en-US');

    /* While a fee bill stands, it is the bill. The repair amount is parked and
       comes back when the flag is lifted; it is not typed over here. */
    if (b.amountCents !== undefined) {
      const end = await tqOne<RowDataPacket>(ctx.company!.id,
        'SELECT end_prior_amount_cents FROM repair_orders WHERE id = ?', [id]);
      if (end && end.end_prior_amount_cents != null) {
        return reply.code(400).send({ error: 'This file is on a fee bill. Change the fees, or lift the total loss or cancellation first.' });
      }
    }
    if (b.amountCents !== undefined) {
      sets.push('amount_cents = ?'); vals.push(Math.max(0, Math.round(b.amountCents)));
      notes.push('Amount set to ' + dollars(Math.max(0, Math.round(b.amountCents))));
    }
    if (b.deductibleCents !== undefined) {
      sets.push('deductible_cents = ?'); vals.push(Math.max(0, Math.round(b.deductibleCents)));
      notes.push('Deductible set to ' + dollars(Math.max(0, Math.round(b.deductibleCents))));
    }
    if (b.laborHours !== undefined) {
      sets.push('labor_hours = ?'); vals.push(Math.max(0, Number(b.laborHours)));
      notes.push('Labor hours set to ' + Number(b.laborHours));
    }
    /* What the shop gave away on top (a promise to the customer), and what the
       insurer refused to pay. Both narrow a net-of-costs commission base when
       the person's plan ticks them. */
    /* A promise after the commission was paid is not automatic. It is held out
       of the formula and put to owner and accounting, who decide whether it
       comes off this week's sales pay. Once one is raised on a file, only they
       may change the promise amount. */
    let late: { from: number; to: number; paid: { id: number; userId: number; ratePct: number } } | null = null;
    if (b.discountCents !== undefined) {
      const to = Math.max(0, Math.round(b.discountCents));
      const cur = await tqOne<RowDataPacket & { discount_cents: number }>(ctx.company!.id,
        'SELECT discount_cents FROM repair_orders WHERE id = ?', [id]);
      const from = Number(cur?.discount_cents) || 0;
      if (to !== from) {
        const paid = await paidCommission(ctx.company!.id, id);
        if (paid) {
          const raised = await tqOne<RowDataPacket>(ctx.company!.id,
            'SELECT id FROM commission_reviews WHERE ro_id = ? LIMIT 1', [id]);
          if (raised && !ctx.caps.editPayPlans) {
            return reply.code(403).send({ error: 'The sales commission on this file has been paid and a promise is already flagged. Only owner and accounting can change the promise amount now.' });
          }
          late = { from, to, paid };
        }
      }
    }
    if (b.discountCents !== undefined) {
      sets.push('discount_cents = ?'); vals.push(Math.max(0, Math.round(b.discountCents)));
      notes.push('Promises given set to ' + dollars(Math.max(0, Math.round(b.discountCents))));
    }
    if (b.shortpayCents !== undefined) {
      sets.push('shortpay_cents = ?'); vals.push(Math.max(0, Math.round(b.shortpayCents)));
      notes.push('Insurance short-pay set to ' + dollars(Math.max(0, Math.round(b.shortpayCents))));
    }
    if (!sets.length) return reply.code(400).send({ error: 'Nothing to change' });

    vals.push(id);
    await texec(ctx.company!.id, `UPDATE repair_orders SET ${sets.join(', ')} WHERE id = ?`, vals);
    await texec(ctx.company!.id,
      `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
      [id, notes.join('. ') + '.', ctx.user.id, ctx.user.name]
    );

    /* The commission follows the money. A supplement that adds $2k, or an
       insurer who pays $8k on a $10k approval, re-works the salesperson's line:
       unpaid it is corrected in place; already paid, the difference lands as an
       adjustment, plus or minus, on the week the change is made. */
    if (late) {
      const cid = ctx.company!.id;
      await texec(cid, `
        INSERT INTO commission_reviews
          (ro_id, user_id, paid_line_id, from_cents, to_cents, delta_cents, rate_pct, raised_by, raised_by_name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, late.paid.userId, late.paid.id, late.from, late.to, late.to - late.from, late.paid.ratePct,
         ctx.user.id, ctx.user.name]);
      const ro = await tqOne<RowDataPacket & { ro_number: string }>(cid, 'SELECT ro_number FROM repair_orders WHERE id = ?', [id]);
      /* Amounts stay out of the message: it goes by email too, and commission is
         its own capability. The figures are on the file for those who hold it. */
      await notify({
        companyId: cid, event: 'pay.review', roId: id,
        title: `Promise changed after commission was paid — RO ${ro?.ro_number ?? id}`,
        body: `${ctx.user.name} changed the promise amount on a file whose sales commission was already paid. Open the file to decide whether it comes off this week's sales pay.`,
        actorUserId: ctx.user.id, directUserIds: await payPlanEditors(cid), onlyDirect: true,
        dedupeKey: `payreview:${id}:${Date.now()}`
      }).catch(e => req.log.error(e));
      await audit(cid, actorFrom(req), {
        entity: 'ro', entityId: id, roId: id, action: 'promise_after_payout', area: 'Money',
        label: `Promise changed after the commission was paid — RO ${ro?.ro_number ?? id}`,
        changes: [{ field: 'Promises given', from: String(late.from / 100), to: String(late.to / 100) }]
      });
    }
    if (b.amountCents !== undefined || b.discountCents !== undefined || b.shortpayCents !== undefined) {
      await reconcile(ctx.company!.id, id, `money changed by ${ctx.user.name}`).catch(e => req.log.error(e));
    }
    return { ok: true, flagged: !!late };
  });

  /**
   * Salesperson 2 and 3 and the percentages. Salesperson 1 is the ordinary
   * sales assignment. Once a commission on the file is paid, only owner and
   * accounting may change it, and the change is settled as adjustments on this
   * week — paid lines are never rewritten.
   */
  app.patch('/api/ro/:id/sales-split', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const cid = ctx.company!.id;
    const id = Number((req.params as { id: string }).id);
    const paid = !!(await tqOne<RowDataPacket>(cid, "SELECT id FROM commission_lines WHERE ro_id = ? AND kind = 'commission' AND paid_at IS NOT NULL LIMIT 1", [id]));
    if (paid ? !ctx.caps.editPayPlans : !(ctx.caps.editAssignments || ctx.caps.editPayPlans)) {
      return reply.code(403).send({ error: paid
        ? 'The commission on this file has been paid. Only owner and accounting can change the split now.'
        : 'Not permitted' });
    }
    const b = req.body as { ownerPct?: number; sales2UserId?: number | null; sales2Pct?: number; sales3UserId?: number | null; sales3Pct?: number };
    const s1 = await tqOne<RowDataPacket & { user_id: number }>(cid, "SELECT user_id FROM ro_assignments WHERE ro_id = ? AND position_key = 'sales'", [id]);
    const err = splitError(s1?.user_id ? Number(s1.user_id) : null, b);
    if (err) return reply.code(400).send({ error: err });
    const cols = splitColumns('sales_pct', b), was = (await roSplits(cid, id)).map(s => s.userId);
    await texec(cid, `UPDATE repair_orders SET ${cols.map(([c]) => c + ' = ?').join(', ')} WHERE id = ?`, [...cols.map(([, v]) => v), id]);
    const ids = [b.sales2UserId, b.sales3UserId].filter(Boolean).map(Number);
    const names = ids.length ? await tq<RowDataPacket[]>(cid, 'SELECT display_name FROM staff WHERE user_id IN (?)', [ids]).catch(() => []) : [];
    await texec(cid, `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
      [id, ids.length ? `Sales split set: ${names.map(n => n.display_name).join(', ')} share the sale.` : 'Sales split removed.', ctx.user.id, ctx.user.name]);
    const ro = await tqOne<RowDataPacket & { ro_number: string }>(cid, 'SELECT ro_number FROM repair_orders WHERE id = ?', [id]);
    await warnNoPlan(cid, [...(s1?.user_id ? [Number(s1.user_id)] : []), ...ids], { roId: id, label: `RO ${ro?.ro_number ?? id}` }, ctx.user.id);
    await tellAdded(cid, ids.filter(u => !was.includes(u)), { roId: id, label: `RO ${ro?.ro_number ?? id}` }, ctx.user);
    await audit(cid, actorFrom(req), { entity: 'ro', entityId: id, roId: id, action: 'sales_split', area: 'Money',
      label: `Sales split — RO ${ro?.ro_number ?? id}`, changes: [{ field: 'Split', from: null, to: ids.length ? `${ids.length + 1} people` : 'none' }] });
    await reconcile(cid, id, `sales split changed by ${ctx.user.name}`).catch(e => req.log.error(e));
    return { ok: true };
  });

  /** Owner and accounting settle a promise made after the commission was paid. */
  app.post('/api/ro/:id/commission-reviews/:rid', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.editPayPlans) return reply.code(403).send({ error: 'Not permitted' });
    const p = req.params as { id: string; rid: string };
    const b = req.body as { decision?: 'adjust' | 'none'; adjustCents?: number; note?: string };
    if (b.decision !== 'adjust' && b.decision !== 'none') return reply.code(400).send({ error: 'Pick one.' });
    try {
      const r = await decideReview(ctx.company!.id, Number(p.id), Number(p.rid),
        { decision: b.decision, adjustCents: b.adjustCents, note: (b.note ?? '').trim().slice(0, 200) || null },
        { userId: ctx.user.id, userName: ctx.user.name });
      await audit(ctx.company!.id, actorFrom(req), {
        entity: 'ro', entityId: Number(p.id), roId: Number(p.id), action: 'promise_review_decided', area: 'Money',
        label: r.adjustCents ? `Late promise — ${(r.adjustCents / 100).toFixed(2)} on this week's sales pay` : 'Late promise — no deduction',
        changes: [{ field: 'Sales pay', from: null, to: r.adjustCents ? String(r.adjustCents / 100) : 'none' }]
      });
      return { ok: true, ...r };
    } catch (e) {
      const err = e as Error & { code?: number };
      return reply.code(err.code ?? 500).send({ error: err.message });
    }
  });

  app.patch('/api/ro/:id/dates', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.editRepairOrders) return reply.code(403).send({ error: 'Not permitted' });

    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;
    const b = req.body as Record<string, string | null>;

    const map: Record<string, { col: string; label: string; time: boolean }> = {
      openedAt:    { col: 'opened_at',    label: 'Date in',        time: true },
      approvedAt:  { col: 'approved_at',  label: 'Date approved',  time: true },
      deliveredAt: { col: 'delivered_at', label: 'Date completed', time: true },
      closedAt:    { col: 'picked_up_at', label: 'Date picked up', time: true },
      promisedAt:  { col: 'promised_at',  label: 'Promised',       time: false },
      dateOfLoss:  { col: 'date_of_loss', label: 'Date of loss',   time: false }
    };

    const before = await tqOne<RowDataPacket>(cid,
      `SELECT opened_at, approved_at, delivered_at, closed_at, promised_at, date_of_loss
       FROM repair_orders WHERE id = ?`, [id]);
    if (!before) return reply.code(404).send({ error: 'No such repair order' });

    const sets: string[] = [];
    const vals: unknown[] = [];
    const changes: string[] = [];

    /* Order is checked by calendar day in the shop's timezone, because the
       drawer sends a plain date for completed and picked up and the date in
       carries a time. Comparing instants refused a car in and out the same day:
       "2026-10-02" read as midnight, before a 10:30 check-in. */
    const tz = ctx.company!.timezone || 'America/Chicago';
    const ymd = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
    const parse = (raw: string, time: boolean) => new Date(time && raw.length === 10 ? raw + 'T12:00' : raw);
    const opened = b.openedAt ? parse(b.openedAt, true) : new Date(before.opened_at as string);

    for (const [key, def] of Object.entries(map)) {
      if (b[key] === undefined) continue;
      const raw = b[key];

      if (raw === null || raw === '') {
        if (def.col === 'opened_at') {
          return reply.code(400).send({ error: 'Date in cannot be emptied.' });
        }
        sets.push(`${def.col} = NULL`);
        vals.push();
        changes.push(`${def.label} cleared`);
        continue;
      }

      // Accept "2026-08-06" or "2026-08-06T14:30" from either input type.
      let d = parse(raw, def.time);
      if (isNaN(d.getTime())) {
        return reply.code(400).send({ error: `${def.label} is not a valid date.` });
      }

      if (key === 'deliveredAt' || key === 'closedAt') {
        if (!isNaN(opened.getTime()) && ymd(d) < ymd(opened)) {
          return reply.code(400).send({ error: `${def.label} cannot be before the date in.` });
        }
        /* Same day, given as a plain date: stamp it no earlier than the car
           came in, so cycle time is never negative. */
        if (raw.length === 10 && d < opened) d = new Date(opened.getTime());
      }

      sets.push(`${def.col} = ?`);
      vals.push(def.time ? d : raw.slice(0, 10));
      changes.push(`${def.label} set to ${d.toLocaleDateString('en-US', {
        month: 'short', day: 'numeric', year: 'numeric',
        ...(key === 'openedAt' && raw.length > 10 ? { hour: 'numeric', minute: '2-digit', timeZone: tz } : {})
      })}`);
    }

    if (!sets.length) return reply.code(400).send({ error: 'Nothing to change' });

    vals.push(id);
    await texec(cid, `UPDATE repair_orders SET ${sets.join(', ')} WHERE id = ?`, vals);

    await texec(cid,
      `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
      [id, changes.join('. ') + '.', ctx.user.id, ctx.user.name]
    );

    /* Typing a date by hand is the correction path for a stamp fired wrongly on
       the board: the pay ledger follows the date the desk says is true. */
    for (const [key, trig] of [['approvedAt', 'approval'], ['deliveredAt', 'car_gone']] as const) {
      if (b[key] === undefined) continue;
      const raw = b[key];
      await correctTrigger(cid, id, trig,
        raw === null || raw === '' ? null : new Date(raw.length === 10 ? raw + 'T12:00' : raw),
        { userId: ctx.user.id, userName: ctx.user.name }
      ).catch(e => req.log.error(e));
    }

    return { ok: true };
  });

  /**
   * Edit the file's own facts: who the customer is, what the car is, and the
   * insurance side. Three blocks on the drawer, one save each, but one endpoint
   * — it all lands in the same three tables and the same note.
   *
   * Blank clears a value. The carrier is matched by name against the insurance
   * clients and created if it is new, so typing "GEICO" on a file that came in
   * from an estimate does the right thing without a trip to the Clients screen.
   */
  app.patch('/api/ro/:id/details', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.editRepairOrders) return reply.code(403).send({ error: 'Not permitted' });

    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;
    const b = req.body as Record<string, string | number | null | undefined>;

    const str = (v: unknown, n: number): string | null => {
      if (v === null) return null;
      const s = String(v ?? '').trim();
      return s ? s.slice(0, n) : null;
    };
    const num = (v: unknown): number | null => {
      if (v === null || v === undefined || String(v).trim() === '') return null;
      const x = Number(String(v).replace(/[^0-9.]/g, ''));
      return isNaN(x) ? null : x;
    };

    const ro = await tqOne<RowDataPacket>(cid,
      `SELECT r.id, r.client_id, r.vehicle_id, r.insurer_client_id, r.ro_number, r.voided_at,
              r.claim_number, r.policy_number, r.date_of_loss, r.adjuster, r.ro_type,
              c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
              c.address AS customer_address, c.city AS customer_city, c.state AS customer_state,
              c.zip AS customer_zip, c.kind AS customer_kind,
              ins.name AS insurer_name,
              v.year, v.make, v.model, v.color, v.vin, v.plate, v.plate_state, v.mileage
       FROM repair_orders r
       LEFT JOIN clients c ON c.id = r.client_id
       LEFT JOIN clients ins ON ins.id = r.insurer_client_id
       LEFT JOIN vehicles v ON v.id = r.vehicle_id
       WHERE r.id = ?`, [id]);
    if (!ro) return reply.code(404).send({ error: 'No such repair order' });

    const changes: string[] = [];
    const changed = (label: string, was: unknown, now: unknown): void => {
      const a = was === null || was === undefined || was === '' ? null : String(was);
      const z = now === null || now === undefined || now === '' ? null : String(now);
      if (a === z) return;
      changes.push(z === null ? `${label} cleared` : `${label} set to ${z}`);
    };

    /* Before the transaction, so a refused address does not leave a half-edited
       file behind. */
    if (typeof b.customerEmail === 'string' && b.customerEmail.trim()) {
      const refused = await refuseEmail(cid, b.customerEmail as string, 'file edit');
      if (refused) return reply.code(409).send({ error: refused, field: 'customerEmail' });
    }

    await withTenantTx(cid, async (c) => {
      /* -------------------------------------------------- customer */
      const custCols: Array<[string, string, string, number]> = [
        ['customerName', 'name', 'Name', 190],
        ['customerPhone', 'phone', 'Phone', 32],
        ['customerEmail', 'email', 'Email', 190],
        ['customerAddress', 'address', 'Address', 190],
        ['customerCity', 'city', 'City', 90],
        ['customerState', 'state', 'State', 32],
        ['customerZip', 'zip', 'ZIP', 16]
      ];
      const custSets: string[] = [];
      const custVals: unknown[] = [];
      /* Seeing the address and changing it are separate ticks. Accounting can
         read it and must not rewrite it; a role with neither never gets this
         far, because the block is not drawn and the columns are not sent. */
      const mayEditContact = ctx.caps.editCustomerContact;
      const CONTACT_COLS = new Set(['phone', 'email', 'address', 'city', 'state', 'zip']);

      /* A wholesale account is shared by every file billed to it. Editing the
         customer block on one file used to UPDATE that shared row, so renaming
         one One Legacy car renamed the account on all of them. On an account
         file the customer block is never written: the drawer offers a picker,
         which sends `clientId`, and that moves THIS file (and its car) to the
         picked account by id. The account's own details are edited in Clients. */
      const onAccount = !!ro.client_id && !!ro.customer_kind && ro.customer_kind !== 'retail';
      if (onAccount) {
        for (const [key] of custCols) {
          if (b[key] !== undefined) {
            throw Object.assign(new Error(
              `${ro.customer_name} is a wholesale account shared by its other files. ` +
              'Pick a different account for this file, or change the account in Clients.'
            ), { statusCode: 409, field: key });
          }
        }
        const to = b.clientId === undefined || b.clientId === null ? null : Number(b.clientId);
        if (to && to !== Number(ro.client_id)) {
          const [hit] = await c.query<RowDataPacket[]>(
            `SELECT id, name FROM clients
              WHERE id = ? AND kind = 'wholesale' AND active = 1`, [to]);
          if (!hit.length) {
            throw Object.assign(new Error('That wholesale account is not available. Pick another.'),
              { statusCode: 400, field: 'clientId' });
          }
          await c.query('UPDATE repair_orders SET client_id = ? WHERE id = ?', [to, id]);
          if (ro.vehicle_id) {
            await c.query('UPDATE vehicles SET client_id = ? WHERE id = ? AND client_id = ?',
              [to, ro.vehicle_id, ro.client_id]);
          }
          changes.push(`Moved from ${ro.customer_name} to ${hit[0].name as string}`);
          ro.client_id = to;
        }
      } else if (b.clientId !== undefined) {
        throw Object.assign(new Error('Only a wholesale file is moved between accounts.'),
          { statusCode: 400, field: 'clientId' });
      }

      for (const [key, col, label, len] of custCols) {
        if (onAccount) break;
        if (b[key] === undefined) continue;
        if (CONTACT_COLS.has(col) && !mayEditContact) {
          throw Object.assign(
            new Error('Your role can see the customer\'s contact details but not change them.'),
            { statusCode: 403 });
        }
        const v = str(b[key], len);
        if (col === 'name' && !v) {
          throw Object.assign(new Error('A customer needs a name.'), { statusCode: 400 });
        }
        changed(label, ro[`customer_${col === 'name' ? 'name' : col}`], v);
        custSets.push(`${col} = ?`);
        custVals.push(v);
      }
      /* A file whose customer edits used to vanish.
       *
       * `client_id` can be NULL — `POST /api/ro` only writes a client row when a
       * name was given, and an EMS import can land without one. This block
       * used to be `if (custSets.length && ro.client_id)`, so on such a file the
       * name read blank, every correction was accepted, written nowhere, and
       * reported as saved. Typing the name back in did nothing, forever.
       *
       * Now the missing record is created, the file is pointed at it, and an
       * orphan vehicle row is adopted at the same time. */
      if (custSets.length && !ro.client_id) {
        const name = str(b.customerName, 190);
        if (!name) {
          throw Object.assign(new Error(
            'This file has no customer record yet — type the name in with the rest and it will be created.'
          ), { statusCode: 400 });
        }
        const cols = custSets.map(s => s.split(' = ')[0]);
        const [cl] = await c.query<ResultSetHeader>(
          `INSERT INTO clients (kind, ${cols.join(', ')})
           VALUES ('retail', ${cols.map(() => '?').join(', ')})`, custVals);
        await c.query('UPDATE repair_orders SET client_id = ? WHERE id = ?', [cl.insertId, id]);
        /* The car was on the file with nobody owning it. */
        if (ro.vehicle_id) {
          await c.query('UPDATE vehicles SET client_id = ? WHERE id = ? AND client_id IS NULL',
            [cl.insertId, ro.vehicle_id]);
        }
        changes.push(`Customer record created for ${name}`);
        ro.client_id = cl.insertId;
      } else if (custSets.length && ro.client_id) {
        custVals.push(ro.client_id);
        await c.query(`UPDATE clients SET ${custSets.join(', ')} WHERE id = ?`, custVals);
      }

      /* -------------------------------------------------- vehicle */
      const vehSets: string[] = [];
      const vehVals: unknown[] = [];
      const push = (col: string, label: string, v: unknown): void => {
        changed(label, ro[col], v);
        vehSets.push(`${col} = ?`);
        vehVals.push(v);
      };
      if (b.year !== undefined) push('year', 'Year', num(b.year));
      if (b.make !== undefined) push('make', 'Make', str(b.make, 64));
      if (b.model !== undefined) push('model', 'Model', str(b.model, 96));
      if (b.color !== undefined) push('color', 'Colour', str(b.color, 64));
      if (b.vin !== undefined) push('vin', 'VIN', str(b.vin, 24));
      if (b.plate !== undefined) push('plate', 'Plate', str(b.plate, 16));
      if (b.plateState !== undefined) push('plate_state', 'Plate state', str(b.plateState, 8));
      if (b.mileage !== undefined) push('mileage', 'Mileage', num(b.mileage));

      if (vehSets.length) {
        if (ro.vehicle_id) {
          vehVals.push(ro.vehicle_id);
          await c.query(`UPDATE vehicles SET ${vehSets.join(', ')} WHERE id = ?`, vehVals);
        } else {
          // A file checked in without a vehicle row gets one the first time
          // somebody types into the block.
          const [v] = await c.query<ResultSetHeader>(
            `INSERT INTO vehicles (client_id, ${vehSets.map(s => s.split(' = ')[0]).join(', ')})
             VALUES (?, ${vehSets.map(() => '?').join(', ')})`,
            [ro.client_id, ...vehVals]);
          await c.query('UPDATE repair_orders SET vehicle_id = ? WHERE id = ?', [v.insertId, id]);
        }
      }

      /* -------------------------------------------- insurance and loss */
      const roSets: string[] = [];
      const roVals: unknown[] = [];

      /**
       * The file's number, correctable.
       *
       * A voided file parks on `VOID-<id>` so the real number can be reused,
       * and that placeholder is what somebody sees when they open a file that
       * was voided — it is not corruption and it is not fixed here: reopening
       * the file is what gives it a number back, and renaming a voided row
       * would put the released number back into use behind the shop's back.
       */
      if (b.roNumber !== undefined) {
        const want = str(b.roNumber, 32);
        if (!want) {
          throw Object.assign(new Error('A file needs a number.'), { statusCode: 400 });
        }
        if (ro.voided_at) {
          throw Object.assign(new Error(
            'That file is voided, so it is parked on a placeholder number. Bring it back from the void to give it a number — that is where the number is chosen.'
          ), { statusCode: 400 });
        }
        if (want !== String(ro.ro_number)) {
          const [dup] = await c.query<RowDataPacket[]>(
            'SELECT id FROM repair_orders WHERE ro_number = ? AND id <> ?', [want, id]);
          if (dup.length) {
            throw Object.assign(new Error(`RO ${want} is already taken.`), { statusCode: 409 });
          }
          changed('RO number', ro.ro_number, want);
          roSets.push('ro_number = ?'); roVals.push(want);
        }
      }

      if (b.insurer !== undefined) {
        const name = str(b.insurer, 190);
        let insurerId: number | null = null;

        if (name) {
          const [hit] = await c.query<RowDataPacket[]>(
            `SELECT id, name FROM clients WHERE kind = 'insurance' AND name = ? LIMIT 1`, [name]);
          if (hit.length) {
            insurerId = hit[0].id as number;
          } else {
            const [ins] = await c.query<ResultSetHeader>(
              `INSERT INTO clients (kind, name) VALUES ('insurance', ?)`, [name]);
            insurerId = ins.insertId;
            changes.push(`${name} added as a carrier`);
          }
        }

        changed('Carrier', ro.insurer_name, name);
        roSets.push('insurer_client_id = ?');
        roVals.push(insurerId);
      }

      if (b.claimNumber !== undefined) {
        const v = str(b.claimNumber, 64);
        changed('Claim number', ro.claim_number, v);
        roSets.push('claim_number = ?'); roVals.push(v);
      }
      if (b.policyNumber !== undefined) {
        const v = str(b.policyNumber, 64);
        changed('Policy number', ro.policy_number, v);
        roSets.push('policy_number = ?'); roVals.push(v);
      }
      if (b.adjuster !== undefined) {
        const v = str(b.adjuster, 120);
        changed('Adjuster', ro.adjuster, v);
        roSets.push('adjuster = ?'); roVals.push(v);
      }
      if (b.dateOfLoss !== undefined) {
        const raw = str(b.dateOfLoss, 10);
        if (raw && isNaN(new Date(raw).getTime())) {
          throw Object.assign(new Error('That date of loss is not a date.'), { statusCode: 400 });
        }
        changed('Date of loss', ro.date_of_loss
          ? new Date(ro.date_of_loss as string).toISOString().slice(0, 10) : null, raw);
        roSets.push('date_of_loss = ?'); roVals.push(raw);
      }
      if (b.roType !== undefined) {
        const v = String(b.roType);
        if (!['repair', 'wholesale', 'warranty'].includes(v)) {
          throw Object.assign(new Error('That is not a file type.'), { statusCode: 400 });
        }
        changed('Type', ro.ro_type, v);
        roSets.push('ro_type = ?'); roVals.push(v);
      }

      if (roSets.length) {
        roVals.push(id);
        await c.query(`UPDATE repair_orders SET ${roSets.join(', ')} WHERE id = ?`, roVals);
      }

      if (changes.length) {
        await c.query(
          `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
          [id, changes.join('. ') + '.', ctx.user.id, ctx.user.name]);
        /* In the same transaction as the edit: a write that fails leaves no
           entry, and an entry cannot exist without its write. */
        await auditIn(c, actorFrom(req), {
          entity: 'repair_order', entityId: id, roId: id, action: 'edit_details',
          area: 'Repair order',
          label: changes.length === 1 ? changes[0] : changes.length + ' fields edited on the file',
          changes: changes.map(t => ({ field: t, from: null, to: null })),
          detail: { changes }
        });
      }
    });

    return { ok: true, changed: changes.length, changes };
  });

  app.put('/api/ro/:id/assign/:position', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.editAssignments) return reply.code(403).send({ error: 'Not permitted' });
    const id = Number((req.params as { id: string }).id);
    const position = (req.params as { position: string }).position;
    const { userId, displayName } = req.body as { userId: number | null; displayName: string | null };

    /* Salesperson 1 is who the commission goes to. Once it is paid, moving it is
       owner and accounting's call, same as the split. */
    if (position === 'sales' && !ctx.caps.editPayPlans) {
      const paid = await tqOne<RowDataPacket>(ctx.company!.id,
        "SELECT id FROM commission_lines WHERE ro_id = ? AND kind = 'commission' AND paid_at IS NOT NULL LIMIT 1", [id]);
      if (paid) return reply.code(403).send({ error: 'The commission on this file has been paid. Only owner and accounting can change the salesperson now.' });
    }

    await texec(ctx.company!.id,
      `INSERT INTO ro_assignments (ro_id, position_key, user_id, display_name, assigned_by)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), display_name = VALUES(display_name),
         assigned_at = NOW(), assigned_by = VALUES(assigned_by)`,
      [id, position, userId, displayName, ctx.user.id]
    );

    await texec(ctx.company!.id,
      `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
      [id, displayName ? `${position} assigned to ${displayName}.` : `${position} assignment cleared.`,
       ctx.user.id, ctx.user.name]
    );

    /* The commission moves with the salesperson: the old one's unpaid lines go,
       paid ones are reversed on this week, the new one's are written. */
    if (position === 'sales') {
      if (userId) await warnNoPlan(ctx.company!.id, [Number(userId)], { roId: id, label: `this file` }, ctx.user.id);
      await reconcile(ctx.company!.id, id, `salesperson changed by ${ctx.user.name}`).catch(e => req.log.error(e));
    }

    if (userId) {
      const ro = await tqOne<RowDataPacket & { ro_number: string; vehicle: string | null }>(
        ctx.company!.id, `SELECT r.ro_number, CONCAT_WS(' ', v.year, v.make, v.model) AS vehicle
                          FROM repair_orders r LEFT JOIN vehicles v ON v.id = r.vehicle_id WHERE r.id = ?`, [id]
      );
      await notify({
        companyId: ctx.company!.id,
        event: 'assign.file',
        roId: id,
        directUserIds: [userId],
        title: `Assigned to you — RO ${ro?.ro_number ?? id}`,
        body: `${ro?.vehicle || 'A file'} is yours as ${position}.`,
        actorUserId: ctx.user.id,
        dedupeKey: `assign:${id}:${position}:${userId}`
      }).catch(e => req.log.error(e));
    }

    return { ok: true };
  });

  /**
   * Void a file. Not a status and not a hold: the file keeps the slot it was in
   * and the flag takes it off the board. Parts still needed are cancelled;
   * anything already ordered is flagged for return and the desk hears about it.
   * The number is released so it can be reused straight away.
   */
  app.post('/api/ro/:id/void', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.voidRepairOrders) return reply.code(403).send({ error: 'Not permitted' });

    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;
    const b = req.body as { reason?: string; note?: string };
    const reason = (b.reason ?? '').trim();
    if (!reason) return reply.code(400).send({ error: 'A reason is required to void a file.' });

    const result = await withTenantTx(cid, async (c) => {
      const [rows] = await c.query<RowDataPacket[]>(
        `SELECT r.id, r.ro_number, r.status_slot, r.amount_cents, r.voided_at, r.closed_at,
                s.label AS status_label
         FROM repair_orders r LEFT JOIN statuses s ON s.slot_id = r.status_slot
         WHERE r.id = ? FOR UPDATE`, [id]);
      const ro = rows[0];
      if (!ro) return { error: 'No such repair order', code: 404 };
      if (ro.voided_at) return { error: 'That file is already voided.', code: 409 };

      // Parts still on paper go away; parts already bought have to come back.
      const [cancelled] = await c.query<ResultSetHeader>(
        `UPDATE parts_lines SET state = 'not_needed', gating = 0
         WHERE ro_id = ? AND state = 'need'`, [id]);
      const [flagged] = await c.query<ResultSetHeader>(
        `UPDATE parts_lines SET return_flagged_at = NOW(), return_cleared_at = NULL, gating = 0
         WHERE ro_id = ? AND state IN ('ordered','partial','received','backordered')
           AND return_flagged_at IS NULL`, [id]);

      const [v] = await c.query<ResultSetHeader>(
        `INSERT INTO ro_voids
           (ro_id, ro_number, reason, note, status_slot, amount_cents,
            parts_cancelled, parts_flagged, voided_by, voided_by_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, ro.ro_number, reason.slice(0, 48), (b.note ?? '').trim().slice(0, 255) || null,
         ro.status_slot, ro.amount_cents ?? 0, cancelled.affectedRows, flagged.affectedRows,
         ctx.user.id, ctx.user.name]);

      // The number goes back in the pool. uq_ro_number still has to hold, so the
      // row parks on a placeholder until a reopen gives it a real one.
      await c.query(
        `UPDATE repair_orders
         SET voided_at = NOW(), ro_number = ?,
             on_hold = 0, hold_reason = NULL, hold_owner = NULL, hold_since = NULL
         WHERE id = ?`,
        [`VOID-${id}`, id]);

      if (ro.status_slot) {
        await c.query(
          `INSERT INTO ro_status_history
             (ro_id, from_slot, to_slot, from_label, to_label, reason, user_id, user_name)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [id, ro.status_slot, ro.status_slot, ro.status_label, ro.status_label,
           `Voided — ${reason}`, ctx.user.id, ctx.user.name]);
      }

      await c.query(
        `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
        [id, `RO ${ro.ro_number} voided — ${reason}.` +
             (flagged.affectedRows ? ` ${flagged.affectedRows} ordered part line${flagged.affectedRows === 1 ? '' : 's'} flagged for return.` : '') +
             (cancelled.affectedRows ? ` ${cancelled.affectedRows} line${cancelled.affectedRows === 1 ? '' : 's'} cancelled.` : '') +
             ` The number is free to reuse.`,
         ctx.user.id, ctx.user.name]);

      await c.query(
        `INSERT INTO audit_log (user_id, user_name, entity, entity_id, action, detail)
         VALUES (?, ?, 'repair_order', ?, 'void', ?)`,
        [ctx.user.id, ctx.user.name, id, JSON.stringify({
          roNumber: ro.ro_number, reason, note: b.note ?? null,
          statusSlot: ro.status_slot, voidId: v.insertId,
          partsCancelled: cancelled.affectedRows, partsFlagged: flagged.affectedRows
        })]);

      return {
        voidId: v.insertId, roNumber: ro.ro_number as string,
        partsCancelled: cancelled.affectedRows, partsFlagged: flagged.affectedRows
      };
    });

    if ('error' in result) return reply.code(result.code ?? 400).send({ error: result.error });

    // The void itself goes unannounced — it is in the log. The returns are not:
    // somebody has to send those parts back.
    if (result.partsFlagged) {
      await notify({
        companyId: cid,
        event: 'parts.return',
        roId: id,
        title: `Returns to make — RO ${result.roNumber} voided`,
        body: `${result.partsFlagged} ordered part line${result.partsFlagged === 1 ? '' : 's'} to send back. They stay on the returns list until cleared.`,
        actorUserId: ctx.user.id,
        dedupeKey: `void-return:${result.voidId}`
      }).catch(e => req.log.error(e));
    }

    return { ok: true, ...result };
  });

  /**
   * Bring a voided file back. Same record, and its old number unless another file
   * has taken it. Everything it carried comes with it; whoever reopens
   * picks the slot and says whether the cancelled parts come back.
   */
  app.post('/api/ro/:id/reopen', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.voidRepairOrders) return reply.code(403).send({ error: 'Not permitted' });

    const id = Number((req.params as { id: string }).id);
    const cid = ctx.company!.id;
    const b = req.body as { slot?: string; roNumber?: string; restoreParts?: boolean };
    if (!b.slot) return reply.code(400).send({ error: 'Pick the status it comes back into.' });

    const slot = await tqOne<RowDataPacket & { label: string }>(cid,
      'SELECT slot_id, label FROM statuses WHERE slot_id = ?', [b.slot]);
    if (!slot) return reply.code(400).send({ error: 'No such status.' });

    const result = await withTenantTx(cid, async (c) => {
      const [rows] = await c.query<RowDataPacket[]>(
        `SELECT id, ro_number, voided_at, voided_days, moved_to_company_id FROM repair_orders WHERE id = ? FOR UPDATE`, [id]);
      const ro = rows[0];
      if (!ro) return { error: 'No such repair order', code: 404 };
      if (!ro.voided_at) return { error: 'That file is not voided.', code: 409 };
      if (ro.moved_to_company_id) return { error: 'That file was moved to another location. Move it back from there.', code: 409 };

      const [vrows] = await c.query<RowDataPacket[]>(
        `SELECT id, ro_number FROM ro_voids WHERE ro_id = ? AND reopened_at IS NULL
         ORDER BY id DESC LIMIT 1`, [id]);
      const voidRow = vrows[0];

      let roNumber = (b.roNumber ?? '').trim();
      if (roNumber) {
        const [dup] = await c.query<RowDataPacket[]>(
          'SELECT id FROM repair_orders WHERE ro_number = ? AND id <> ?', [roNumber, id]);
        if (dup.length) return { error: `RO ${roNumber} is already taken.`, code: 409 };
      } else {
        // The number it had, which is the last six of the VIN. Only another file
        // having taken it since means somebody types one.
        roNumber = String(voidRow?.ro_number ?? '');
        if (!roNumber) return { error: 'Type the number it should come back as.', code: 400 };
        const [dup] = await c.query<RowDataPacket[]>(
          'SELECT id FROM repair_orders WHERE ro_number = ? AND id <> ?', [roNumber, id]);
        if (dup.length) return { error: `Another file now has RO ${roNumber}. Type a different number.`, code: 409 };
      }

      // MariaDB sets columns left to right: voided_at has to be cleared after it is read.
      // The clock was stopped while it sat voided, so those days come off the
      // days in shop rather than the original date in being rewritten.
      await c.query(
        `UPDATE repair_orders
         SET ro_number = ?, reopen_count = reopen_count + 1,
             voided_days = voided_days + GREATEST(DATEDIFF(NOW(), voided_at), 0),
             voided_at = NULL,
             status_slot = ?, status_since = NOW()
         WHERE id = ?`, [roNumber, b.slot, id]);

      if (voidRow) {
        await c.query(
          `UPDATE ro_voids SET reopened_at = NOW(), reopened_by = ?, reopened_by_name = ?,
                               reopened_number = ? WHERE id = ?`,
          [ctx.user.id, ctx.user.name, roNumber, voidRow.id]);
      }

      let restored = 0;
      if (b.restoreParts) {
        const [r] = await c.query<ResultSetHeader>(
          `UPDATE parts_lines SET state = 'need', gating = 1
           WHERE ro_id = ? AND state = 'not_needed'`, [id]);
        restored = r.affectedRows;
      }

      await c.query(
        `INSERT INTO ro_status_history
           (ro_id, from_slot, to_slot, to_label, reason, user_id, user_name)
         VALUES (?, NULL, ?, ?, ?, ?, ?)`,
        [id, b.slot, slot.label,
         `Reopened from void as RO ${roNumber}`, ctx.user.id, ctx.user.name]);

      await c.query(
        `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
        [id, `Reopened as RO ${roNumber}, was ${voidRow?.ro_number ?? ro.ro_number}. ` +
             `Back in ${slot.label}.` +
             (restored ? ` ${restored} cancelled part line${restored === 1 ? '' : 's'} restored.` : ' Parts not restored.'),
         ctx.user.id, ctx.user.name]);

      await c.query(
        `INSERT INTO audit_log (user_id, user_name, entity, entity_id, action, detail)
         VALUES (?, ?, 'repair_order', ?, 'reopen', ?)`,
        [ctx.user.id, ctx.user.name, id, JSON.stringify({
          roNumber, wasRoNumber: voidRow?.ro_number ?? null, slot: b.slot, partsRestored: restored
        })]);

      return { roNumber, slot: b.slot, partsRestored: restored };
    });

    if ('error' in result) return reply.code(result.code ?? 400).send({ error: result.error });
    return { ok: true, ...result };
  });
}

/** A technician may only open a file they are on, when the shop says so. */
export async function mayTouch(ctx: Ctx, roId: number): Promise<boolean> {
  if (ctx.caps.seesAllRepairOrders) return true;
  const hit = await tqOne<RowDataPacket>(ctx.company!.id,
    `SELECT 1 AS x FROM ro_assignments WHERE ro_id = ? AND user_id = ?`, [roId, ctx.user.id]);
  return !!hit;
}

export type MoveFrom = RowDataPacket & { status_slot: string | null; lane: string | null; label: string | null; group_id: string | null };
export type MoveTo = RowDataPacket & { slot_id: string; label: string; lane_key: string | null; is_terminal: number; owner_role: string; group_id: string | null };

/**
 * Everything a status move does: the stamps, the history, the note, the
 * notification, the customer's text and the pay triggers. Shared by the status
 * route and the vehicle return, so a car marked Picked Up from the driveway
 * behaves exactly like one marked Picked Up from the board. Permission is the
 * caller's to check.
 */
export async function applyMove(
  ctx: Ctx, id: number, current: MoveFrom, target: MoveTo | null,
  note: string | undefined, reason: string | undefined,
  log: { error: (o: unknown) => void }
): Promise<void> {
  const cid = ctx.company!.id;
    /* The Date picked up box is stamped when the car is marked Picked Up — or
       any status after it, so a file moved straight to Paperwork Verified or
       File Closed gets it too. It used to wait for the terminal status, so
       Picked Up left the box empty and someone typed it by hand. An existing
       date is kept (typed, or from an earlier move). Moving back before
       Picked Up, on a file not closed, clears it: the car is in the shop. */
    const pastPickup = target ? !!(await tqOne<RowDataPacket>(cid, `
      SELECT 1 FROM statuses t JOIN status_groups tg ON tg.group_id = t.group_id,
                    statuses p JOIN status_groups pg ON pg.group_id = p.group_id
      WHERE t.slot_id = ? AND p.slot_id = 'deliver.pickup'
        AND (tg.sort_order > pg.sort_order OR (tg.sort_order = pg.sort_order AND t.sort_order >= p.sort_order))`,
      [target.slot_id])) || !!target.is_terminal : false;

    /* Moving out of an estimate or supplement status and into work is the
       approval. Moving about inside either side is not. */
    const approving = !!target && isWaiting(current.status_slot, current.group_id) && !isWaiting(target.slot_id, target.group_id);
    let approvedNow = 0;
    let noteId = 0;
    const text = note?.trim() ?? '', internal = /^#\s/.test(text);
    const arriving = !!target && current.status_slot === SCHEDULED_SLOT && target.slot_id !== SCHEDULED_SLOT;

    await withTenantTx(cid, async (c: PoolConnection) => {
      /* The car was booked in and is here now. Days in shop start from this. */
      if (arriving) await c.query('UPDATE repair_orders SET opened_at = NOW() WHERE id = ?', [id]);
      if (approving) {
        await c.query('UPDATE repair_orders SET approved_at = COALESCE(approved_at, NOW()) WHERE id = ?', [id]);
        approvedNow = await approveWaiting(c, id, { userId: ctx.user.id, userName: ctx.user.name });
      }
      if (target) {
        const laneChanged = (current.lane ?? null) !== (target.lane_key ?? null);

        await c.query(
          `UPDATE repair_orders SET status_slot = ?, status_since = NOW(),
             closed_at = IF(? = 1, NOW(), IF(close_date IS NULL, NULL, closed_at)),
             /* The pick-up date is its own column: closed_at means closed, and
                stamping it at Picked Up took every picked-up car off the open
                board (tenant 047). */
             picked_up_at = IF(? = 1, COALESCE(picked_up_at, NOW()), IF(close_date IS NULL, NULL, picked_up_at))
           WHERE id = ?`,
          [target.slot_id, target.is_terminal, pastPickup ? 1 : 0, id]
        );

        await c.query(
          `INSERT INTO ro_status_history
             (ro_id, from_slot, to_slot, from_label, to_label, lane_changed, reason, user_id, user_name)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [id, current.status_slot, target.slot_id, current.label, target.label,
           laneChanged ? 1 : 0, reason ?? null, ctx.user.id, ctx.user.name]
        );

        const lanePart = laneChanged
          ? ` — moved from ${current.lane ?? 'unassigned'} to ${target.lane_key ?? 'unassigned'}.`
          : '.';
        await c.query(
          `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
          [id, `Status changed from “${current.label ?? 'unset'}” to “${target.label}”${lanePart}`,
           ctx.user.id, ctx.user.name]
        );
      }

      /* A note ridden in on a status change is still a note — including the
         "# " flag, which must mean the same thing in both boxes. */
      if (text && ctx.caps.addNotes) {
        const [n] = await c.query<ResultSetHeader>(
          `INSERT INTO ro_notes (ro_id, kind, body, internal, user_id, user_name)
           VALUES (?, 'note', ?, ?, ?, ?)`,
          [id, text, internal ? 1 : 0, ctx.user.id, ctx.user.name]
        );
        noteId = n.insertId;
      }
    });

    /* Both note boxes on the board save through here, so this is where a tag in one is
       read. Writing answers your own tags first, as in the notes route. */
    if (noteId) {
      try {
        await clearMentionsFor(cid, id, ctx.user.id, noteId);
        const r = await tqOne<RowDataPacket>(cid, 'SELECT ro_number FROM repair_orders WHERE id = ?', [id]);
        await raiseMentions({ companyId: cid, roId: id, noteId, body: text, byUserId: ctx.user.id,
          byUserName: ctx.user.name, roNumber: r ? String(r.ro_number) : null, internal });
      } catch (e) { log.error(e); }
    }

    if (target) {
      const ro = await tqOne<RowDataPacket & { ro_number: string; vehicle: string | null }>(
        cid, `SELECT r.ro_number, CONCAT_WS(' ', v.year, v.make, v.model) AS vehicle
              FROM repair_orders r LEFT JOIN vehicles v ON v.id = r.vehicle_id WHERE r.id = ?`, [id]
      );
      await notify({
        companyId: cid,
        event: 'status.change',
        roId: id,
        ownerRole: target.owner_role,
        /* What the shop's routing grid keys on. Slot id, not label. */
        slotId: target.slot_id,
        title: `${target.label} — RO ${ro?.ro_number ?? id}`,
        body: `${ro?.vehicle || 'A file'} moved from “${current.label ?? 'unset'}” to “${target.label}”.`,
        actorUserId: ctx.user.id,
        dedupeKey: `status:${id}:${target.slot_id}:${Date.now()}`
      }).catch(e => log.error(e));

      /* The customer's text, if this move has one. Not awaited: Twilio being
         slow must never hold up a status change. */
      void statusText(cid, id, {
        toSlot: target.slot_id, fromLane: current.lane ?? null, toLane: target.lane_key ?? null,
        userId: ctx.user.id, userName: ctx.user.name
      }).catch(e => log.error(e));

      /* The pay stamps. Slot ids are canonical — automations bind here, not to
         labels — so a shop renaming its statuses does not move the money.
         Approval fires the first time the file crosses from intake / teardown /
         estimate into anything past it — Parts, Body, any production lane —
         whichever status it skipped through. A move back within the estimate
         states (Awaiting Approval → Supplement Needed) is not approval. The
         stamp is first-wins, so a later supplement loop never re-dates it. */
      const fired: string[] = [];
      if (target.slot_id === 'intake.arrived' || arriving) fired.push('arrived');
      if (isPreApproval(current.status_slot, current.group_id) && !isPreApproval(target.slot_id, target.group_id)) fired.push('approval');
      if (target.slot_id === 'deliver.pickup') fired.push('car_gone');

      for (const key of fired) {
        await fireTrigger(cid, id, key as 'arrived' | 'approval' | 'car_gone', {
          userId: ctx.user.id, userName: ctx.user.name, source: 'auto',
          note: `on move to ${target.label}`
        }).catch(e => log.error(e));
      }
      /* Commission follows the amount the approval put on the file. */
      if (approvedNow) await reconcile(cid, id, `supplement approved by ${ctx.user.name}`).catch(e => log.error(e));
    }
}
