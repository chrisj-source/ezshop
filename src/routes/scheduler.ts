import { FastifyInstance } from 'fastify';
import { RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { tq, texec, tqOne, withTenantTx } from '../db/tenant';
import { requireCompany, requireFeature } from '../middleware/context';
import { pushAppointment } from './gcal';
import { confirmations, tellSoon } from '../lib/confirm';
import { atTheirs, CLIENT_ADDRESS, LEAD_ADDRESS, ON_FILE, placeNote, readPlace } from '../lib/place';
import { consentText } from '../lib/consent';
import { refuseEmail } from '../lib/suppression';
import { smsReady } from '../lib/sms';
import { agreedProblem, recordAgreed } from './appt-texts';
import { mayBook } from '../permissions';
import { atShopWallClock, closedReason, nextOpen, shopCalendar } from '../lib/shophours';
import { wallClock } from '../lib/shoptime';
import { mexec } from '../db/master';
import { PoolConnection } from 'mysql2/promise';
import { LeadIntake, LeadRef, leadIntake } from '../lib/leadops';
import { LANES } from '../lib/pipeline';
import { isOwnerHere } from '../lib/people-guard';

const KINDS = ['drop', 'pickup', 'return', 'estimate', 'appraiser', 'sublet'] as const;
export type Kind = typeof KINDS[number];

const KIND_LABEL: Record<Kind, string> = {
  drop: 'Drop off', pickup: 'Pick up', return: 'Return',
  estimate: 'Estimate', appraiser: 'Appraiser',
  /* Out to a vendor, not a customer movement — it shares the table because it
     is still a car leaving on a date somebody has to remember. */
  sublet: 'Out to sublet'
};

/**
 * Kinds that are a customer coming in, or a car coming to the shop. Booked with
 * no file and no lead behind them, they raise one. A return or a sublet is about
 * a car that is already here.
 */
const RAISES_LEAD: Kind[] = ['estimate', 'drop', 'appraiser', 'pickup'];
const SOURCES = LANES.flatMap(l => l.sources);

/** An open lead: still being worked, and not on a file. */
const OPEN_LEAD = `l.deleted_at IS NULL AND l.ro_id IS NULL AND l.state NOT IN ('won','lost')
  AND COALESCE(l.pipe_status, '') NOT IN ('junk','unqualified','vendor','not_repairing')`;
const TEN = (c: string) => `RIGHT(REGEXP_REPLACE(COALESCE(${c}, ''), '[^0-9]', ''), 10)`;
const ten = (v: unknown) => { const d = String(v ?? '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };

/** The lead already open for this phone number, when there is exactly one. */
async function openLeadFor(cid: number, phone: unknown): Promise<number | null> {
  const p = ten(phone);
  if (!p) return null;
  const r = await tq<Array<RowDataPacket & { id: number }>>(cid,
    `SELECT l.id FROM leads l WHERE ${OPEN_LEAD} AND ${TEN('l.phone')} = ? LIMIT 2`, [p]);
  return r.length === 1 ? Number(r[0].id) : null;
}

/** A booking's new lead, in the lane its source belongs to and already at Appointment set. */
async function raiseLead(c: PoolConnection, a: {
  apptId: number; name: string; phone: string | null; vehicle: string | null; note: string | null;
  source: string; ownerId: number; ref: LeadRef | null; why: string; userId: number; userName: string;
}): Promise<number> {
  const [seq] = await c.query<RowDataPacket[]>(
    `SELECT COALESCE(MAX(CAST(SUBSTRING(lead_number, 2) AS UNSIGNED)), 0) + 1 AS n FROM leads`);
  const num = 'L' + String(Number(seq[0].n ?? 1)).padStart(5, '0');
  const name = a.name.trim().split(/\s+/);
  const last = name.pop() ?? '';
  const [l] = await c.query<ResultSetHeader>(`
    INSERT INTO leads
      (lead_number, source, state, first_name, last_name, phone, vehicle_text, damage_note, owner_user_id,
       appointment_id, pipe_status, pipe_status_at, first_reply_at, last_followup_at,
       referrer_id, referral_no_fee, referral_fee_cents, referral_payee)
    VALUES (?, ?, 'appraisal_booked', ?, ?, ?, ?, ?, ?, ?, 'appointment_set', NOW(), NOW(), NOW(), ?, ?, ?, ?)`,
    [num, a.source, name.join(' ') || null, last, a.phone, a.vehicle, a.note, a.ownerId, a.apptId,
     a.ref?.id ?? null, a.ref?.noFee ? 1 : 0, a.ref?.fee ?? null, a.ref?.payee ?? null]);
  await c.query(`INSERT INTO lead_events (lead_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
    [l.insertId, a.why, a.userId, a.userName]);
  await c.query('UPDATE appointments SET lead_id = ? WHERE id = ?', [l.insertId, a.apptId]);
  return l.insertId;
}

/** Put a booking on a lead that already exists, the same as booking it from the lead. */
async function bookOnLead(c: PoolConnection, leadId: number, apptId: number, why: string, userId: number, userName: string): Promise<void> {
  await c.query('UPDATE appointments SET lead_id = ? WHERE id = ?', [leadId, apptId]);
  await c.query(`UPDATE leads SET appointment_id = ?, state = IF(state IN ('new','contacted'), 'appraisal_booked', state),
      first_reply_at = COALESCE(first_reply_at, NOW()), last_followup_at = NOW(), chase_notified_at = NULL WHERE id = ?`, [apptId, leadId]);
  await c.query(`INSERT INTO lead_events (lead_id, kind, body, user_id, user_name) VALUES (?, 'appointment', ?, ?, ?)`,
    [leadId, why, userId, userName]);
}

/** The source and the rest of the intake, or a refusal already sent. */
async function readIntake(cid: number, b: LeadIntake, userId: number,
  reply: { code: (n: number) => { send: (x: unknown) => unknown } }): Promise<{ source: string; ownerId: number; ref: LeadRef | null } | null> {
  const source = String(b.source ?? 'phone').toLowerCase();
  if (!SOURCES.includes(source)) { reply.code(400).send({ error: 'Pick how they came in.', field: 'source' }); return null; }
  if (b.ownerUserId && !await tqOne<RowDataPacket>(cid, 'SELECT user_id FROM staff WHERE user_id = ? AND active = 1', [Number(b.ownerUserId)])) {
    reply.code(400).send({ error: 'That sales rep is not on this shop.', field: 'ownerUserId' });
    return null;
  }
  try { return { source, ...await leadIntake(cid, { ...b, source }, userId) }; } catch (e) {
    const x = e as Error & { code?: number; field?: string };
    if (typeof x.code !== 'number') throw e;
    reply.code(x.code).send({ error: x.message, field: x.field });
    return null;
  }
}

export async function registerScheduler(app: FastifyInstance): Promise<void> {

  app.get('/api/schedule-meta', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;

    const settings = await tq<RowDataPacket[]>(ctx.company!.id,
      "SELECT setting_key, setting_value FROM shop_settings WHERE setting_key LIKE 'cap_%' OR setting_key IN ('closed_days','week_start')");
    const map: Record<string, string> = {};
    for (const s of settings) map[s.setting_key as string] = String(s.setting_value ?? '');

    return {
      kinds: KINDS.map(k => ({ key: k, label: KIND_LABEL[k], cap: Number(map['cap_' + k] ?? 0) })),
      closedDays: (map.closed_days ?? '').split(',').map(s => s.trim()).filter(Boolean),
      weekStart: map.week_start || 'monday',
      canOverbook: isOwnerHere(ctx),
      canEditTimeOff: isOwnerHere(ctx),
      raisesLead: RAISES_LEAD,
      canLead: ctx.caps.viewLeads,
      canConvert: ctx.caps.editRepairOrders,
      /* The box that says the customer agreed to texts, with the wording they agreed to. */
      texting: ctx.features.has('sms') && await smsReady(ctx.company!.id),
      consentWording: (await consentText(ctx.company!.id))?.body ?? null
    };
  });

  /** A week of appointments plus each day's remaining capacity. */
  app.get('/api/schedule', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!requireFeature(ctx, 'sched', reply)) return;

    const q = req.query as { from?: string; days?: string };
    const from = q.from && /^\d{4}-\d{2}-\d{2}$/.test(q.from) ? q.from : today();
    const days = Math.min(Math.max(Number(q.days ?? 7), 1), 31);

    const rows = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT a.*, r.ro_number, l.lead_number, l.source AS lead_source, l.ro_id AS lead_ro_id,
             l.deleted_at AS lead_deleted_at, lo.display_name AS lead_owner,
             CONCAT_WS(' ', v.year, v.make, v.model) AS ro_vehicle,
             s.label AS status_label, ${ON_FILE} AS file_address
      FROM appointments a
      LEFT JOIN repair_orders r ON r.id = a.ro_id
      LEFT JOIN clients c ON c.id = r.client_id
      LEFT JOIN leads l ON l.id = a.lead_id
      LEFT JOIN staff lo ON lo.user_id = l.owner_user_id
      LEFT JOIN vehicles v ON v.id = r.vehicle_id
      LEFT JOIN statuses s ON s.slot_id = r.status_slot
      WHERE a.cancelled_at IS NULL
        AND a.starts_at >= ? AND a.starts_at < DATE_ADD(?, INTERVAL ? DAY)
      ORDER BY a.starts_at`,
      [from, from, days]
    );

    const caps = await tq<RowDataPacket[]>(ctx.company!.id,
      "SELECT setting_key, setting_value FROM shop_settings WHERE setting_key LIKE 'cap_%'");
    const cap: Record<string, number> = {};
    for (const c of caps) cap[String(c.setting_key).replace('cap_', '')] = Number(c.setting_value ?? 0);

    const used: Record<string, Record<string, number>> = {};
    for (const a of rows) {
      const day = isoDay(a.starts_at as Date);
      used[day] = used[day] ?? {};
      used[day][a.kind as string] = (used[day][a.kind as string] ?? 0) + 1;
    }

    const timeOff = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT id, user_id, display_name, starts_on, ends_on, start_time, end_time, reason,
             created_name, created_at
      FROM employee_time_off
      WHERE cancelled_at IS NULL
        AND starts_on < DATE_ADD(?, INTERVAL ? DAY) AND ends_on >= ?
      ORDER BY starts_on, display_name`,
      [from, days, from]
    );

    const said = await confirmations(ctx.company!.id, ctx.company!.timezone);
    for (const a of rows) {
      (a as Record<string, unknown>).confirm = said.find(s => s.id === Number(a.id)) ??
        (a.confirm_state === 'confirmed' ? { state: 'confirmed', label: 'Confirmed', note: a.confirm_by, flagged: false } : null);
    }

    /* Everybody sees the week. The phone number goes to those who book or call. */
    return { from, days, capacity: cap, used, timeOff, canBook: mayBook(ctx.caps),
      appointments: mayBook(ctx.caps) ? rows : rows.map(r => ({ ...r, phone: null, email: null, at_address: null, file_address: null, confirm: r.confirm ? { ...r.confirm, phone: null } : null })) };
  });

  /** Days with room, so a rep on the road knows what to promise. */
  app.get('/api/schedule/openings', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;

    const q = req.query as { kind?: string; days?: string };
    const kind = (KINDS as readonly string[]).includes(q.kind ?? '') ? q.kind as Kind : 'drop';
    const days = Math.min(Math.max(Number(q.days ?? 14), 1), 400);

    const capRow = await tqOne<RowDataPacket & { setting_value: string }>(ctx.company!.id,
      'SELECT setting_value FROM shop_settings WHERE setting_key = ?', ['cap_' + kind]);
    const cap = Number(capRow?.setting_value ?? 0);

    const closedRow = await tqOne<RowDataPacket & { setting_value: string }>(ctx.company!.id,
      "SELECT setting_value FROM shop_settings WHERE setting_key = 'closed_days'");
    const closed = String(closedRow?.setting_value ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

    const rows = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT DATE(starts_at) AS day, COUNT(*) AS n
      FROM appointments
      WHERE cancelled_at IS NULL AND kind = ?
        AND starts_at >= CURDATE() AND starts_at < DATE_ADD(CURDATE(), INTERVAL ? DAY)
      GROUP BY DATE(starts_at)`, [kind, days]);

    /* Every kind, by day, so the buttons can say what is left on the day picked. */
    const all = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT DATE_FORMAT(starts_at, '%Y-%m-%d') AS day, kind, COUNT(*) AS n
      FROM appointments
      WHERE cancelled_at IS NULL AND starts_at >= CURDATE() AND starts_at < DATE_ADD(CURDATE(), INTERVAL ? DAY)
      GROUP BY day, kind`, [days]);
    const used: Record<string, Record<string, number>> = {};
    for (const r of all) (used[String(r.day)] ??= {})[String(r.kind)] = Number(r.n);

    const byDay: Record<string, number> = {};
    for (const r of rows) byDay[isoDay(r.day as Date)] = Number(r.n);

    const names = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const out: Array<{ day: string; weekday: string; used: number; cap: number; open: number; closed: boolean }> = [];

    for (let i = 0; i < days; i++) {
      const d = new Date();
      d.setHours(12, 0, 0, 0);
      d.setDate(d.getDate() + i);
      const iso = localDay(d);
      const weekday = names[d.getDay()];
      const isClosed = closed.includes(weekday);
      const usedN = byDay[iso] ?? 0;
      out.push({
        day: iso, weekday, used: usedN, cap,
        open: isClosed ? 0 : Math.max(0, cap - usedN),
        closed: isClosed
      });
    }

    return { kind, capacity: cap, days: out, used };
  });

  /**
   * Book something. Two rules from the shop floor: the daily cap is enforced
   * for everyone but the owner, and a booking for a car with no file (see
   * RAISES_LEAD) lands on a lead, so nothing walks in unrecorded: the one picked,
   * the one already open for that phone number, or a new one.
   */
  app.post('/api/schedule', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!mayBook(ctx.caps)) return reply.code(403).send({ error: 'You can see the schedule but not change it.' });
    if (!requireFeature(ctx, 'sched', reply)) return;

    const cid = ctx.company!.id;
    const b = req.body as {
      kind: Kind; startsAt: string; durationMin?: number;
      roId?: number | null; leadId?: number | null;
      customerName: string; vehicleText?: string; phone?: string; email?: string; note?: string;
      /* The customer agreed to texts. */
      textsOk?: boolean;
      assignedUserId?: number | null;
      override?: boolean;
      /* Transport company on a pickup or return; the vendor on a sublet. */
      carrier?: string;
      /* Sublet only: when the vendor says it is coming back. */
      dueBack?: string;
      /* A new lead even though one is open for this phone number. */
      newLead?: boolean;
      /* The shop goes to the customer, and where when it is not the address on file. */
      atCustomer?: boolean; atAddress?: string;
    } & LeadIntake;

    if (!(KINDS as readonly string[]).includes(b.kind)) {
      return reply.code(400).send({ error: 'Unknown appointment type.' });
    }
    if (!b.startsAt) return reply.code(400).send({ error: 'A date and time are required.' });
    if (!b.customerName?.trim()) return reply.code(400).send({ error: 'A name is required.' });

    const when = wallClock(b.startsAt);
    if (!when) return reply.code(400).send({ error: 'That date is not valid.' });

    const email = String(b.email ?? '').trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return reply.code(400).send({ error: 'That email address is not valid.', field: 'email' });
    const refused = await refuseEmail(cid, email || undefined, 'schedule');
    if (refused) return reply.code(409).send({ error: refused, field: 'email' });
    const noTexts = b.textsOk ? await agreedProblem(cid, b.phone) : null;
    if (noTexts) return reply.code(400).send({ error: noTexts, field: 'textsOk' });

    const day = when.slice(0, 10);
    const assignedUserId = b.assignedUserId ?? null;

    /* Shop hours, the day's limit for this kind, and the person's own day — all
       three, in one place, shared with the move path. See `scheduleGuards`. */
    const guard = await scheduleGuards({
      cid, tz: ctx.company!.timezone, kind: b.kind, when,
      durationMin: b.durationMin ?? 30, assignedUserId,
      ignoreApptId: null, isOwner: isOwnerHere(ctx), override: !!b.override
    });
    if ('refuse' in guard) return reply.code(409).send(guard.refuse);
    const overrideNote = guard.note;

    let leadId: number | null = b.roId ? null : Number(b.leadId) || null;
    if (leadId && !await tqOne<RowDataPacket>(cid, 'SELECT id FROM leads WHERE id = ? AND deleted_at IS NULL', [leadId])) {
      return reply.code(404).send({ error: 'That lead no longer exists.' });
    }
    const wantsLead = !b.roId && !leadId && RAISES_LEAD.includes(b.kind);
    if (wantsLead && !b.newLead) leadId = await openLeadFor(cid, b.phone);
    const intake = wantsLead && !leadId ? await readIntake(cid, b, ctx.user.id, reply) : null;
    if (wantsLead && !leadId && !intake) return;

    const place = await readPlace(cid, b.kind, b, { roId: b.roId, leadId });
    if ('error' in place) return reply.code(400).send(place);

    const result = await withTenantTx(cid, async (c) => {
      const [r] = await c.query<ResultSetHeader>(`
        INSERT INTO appointments
          (kind, starts_at, duration_min, ro_id, lead_id, customer_name, vehicle_text, phone, email, note,
           created_by, assigned_user_id, override_note, carrier, due_back, at_customer, at_address)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [b.kind, when, b.durationMin ?? 30, b.roId ?? null, leadId,
         b.customerName.trim(), b.vehicleText ?? null, b.phone ?? null, email || null, b.note ?? null,
         ctx.user.id, assignedUserId, overrideNote,
         /* Who is carrying the car: a transport company on a pickup, the vendor
            on a sublet. Free text — a sublet vendor is usually a shop down the
            road that will never be a row in this database. */
         (b.carrier ?? '').trim() || null,
         /* Sublet only. Null is the honest "nobody has said yet". */
         b.kind === 'sublet' ? (b.dueBack || null) : null, place.atCustomer, place.atAddress]);

      const apptId = r.insertId;
      const booked = `${KIND_LABEL[b.kind]} booked for ${day}.${placeNote(b.kind, place.atCustomer)}`;
      const onLead = leadId;
      if (leadId) await bookOnLead(c, leadId, apptId, booked, ctx.user.id, ctx.user.name);
      else if (intake) {
        leadId = await raiseLead(c, { apptId, name: b.customerName, phone: b.phone ?? null, vehicle: b.vehicleText ?? null,
          note: b.note ?? null, ...intake, why: `Lead created from the schedule. ${booked}`, userId: ctx.user.id, userName: ctx.user.name });
      }

      if (leadId && email) await c.query("UPDATE leads SET email = ? WHERE id = ? AND COALESCE(email, '') = ''", [email, leadId]);

      if (b.roId) {
        await c.query(
          `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
          [b.roId, booked, ctx.user.id, ctx.user.name]);
      }

      return { id: apptId, leadId, leadCreated: !!leadId && !onLead };
    });

    // Google is push only and best effort: a calendar that is down must not
    // stop a booking being taken at the counter.
    pushAppointment(cid, result.id, 'save').catch(() => {});
    if (b.textsOk) await recordAgreed(cid, b.phone, { roId: b.roId, leadId: result.leadId, apptId: result.id }, ctx.user, req.ip, 'schedule');
    tellSoon(cid, result.id);

    return { ok: true, overrode: overrideNote, ...result };
  });

  /** Open leads and files that look like the person being booked, by phone or by name. */
  app.get('/api/schedule/match', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!mayBook(ctx.caps)) return reply.code(403).send({ error: 'Not permitted' });
    const q = req.query as { phone?: string; name?: string };
    const phone = ten(q.phone), name = String(q.name ?? '').trim();
    if (!phone && name.length < 3) return { leads: [], files: [] };
    const like = '%' + name.replace(/[\\%_]/g, '\\$&') + '%';
    const cid = ctx.company!.id;
    const [leads, files] = await Promise.all([
      tq<RowDataPacket[]>(cid, `
        SELECT l.id, l.lead_number, TRIM(CONCAT_WS(' ', l.first_name, l.last_name)) AS name, l.vehicle_text, s.display_name AS owner, ${LEAD_ADDRESS} AS address
          FROM leads l LEFT JOIN staff s ON s.user_id = l.owner_user_id
         WHERE ${OPEN_LEAD} AND ${phone ? `${TEN('l.phone')} = ?` : "TRIM(CONCAT_WS(' ', l.first_name, l.last_name)) LIKE ?"}
         ORDER BY l.received_at DESC LIMIT 5`, [phone || like]),
      tq<RowDataPacket[]>(cid, `
        SELECT r.id, r.ro_number, c.name, CONCAT_WS(' ', v.year, v.make, v.model) AS vehicle_text, ${CLIENT_ADDRESS} AS address
          FROM repair_orders r JOIN clients c ON c.id = r.client_id LEFT JOIN vehicles v ON v.id = r.vehicle_id
         WHERE r.closed_at IS NULL AND r.close_date IS NULL AND r.voided_at IS NULL
           AND ${phone ? `${TEN('c.phone')} = ?` : 'c.name LIKE ?'}
         ORDER BY r.opened_at DESC LIMIT 5`, [phone || like])
    ]);
    return { leads, files };
  });

  /** Give an appointment that has neither a lead nor a file a lead of its own. */
  app.post('/api/schedule/:id/lead', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!mayBook(ctx.caps)) return reply.code(403).send({ error: 'You can see the schedule but not change it.' });
    const cid = ctx.company!.id, id = Number((req.params as { id: string }).id);
    const b = (req.body ?? {}) as LeadIntake & { newLead?: boolean };
    const a = await tqOne<RowDataPacket>(cid, 'SELECT * FROM appointments WHERE id = ? AND cancelled_at IS NULL', [id]);
    if (!a) return reply.code(404).send({ error: 'That appointment no longer exists.' });
    if (a.lead_id || a.ro_id) return reply.code(409).send({ error: 'That appointment is already on a lead or a file.' });
    const had = b.newLead ? null : await openLeadFor(cid, a.phone);
    const intake = had ? null : await readIntake(cid, b, ctx.user.id, reply);
    if (!had && !intake) return;
    const booked = `${KIND_LABEL[a.kind as Kind]} booked for ${storedWallClock(a.starts_at as Date).slice(0, 10)}.`;
    const leadId = await withTenantTx(cid, async c => {
      /* Two people pressing it at once must not make two leads. */
      const [now] = await c.query<RowDataPacket[]>('SELECT lead_id FROM appointments WHERE id = ? FOR UPDATE', [id]);
      if (now[0]?.lead_id) return Number(now[0].lead_id);
      if (had) { await bookOnLead(c, had, id, booked, ctx.user.id, ctx.user.name); return had; }
      return raiseLead(c, { apptId: id, name: String(a.customer_name), phone: a.phone, vehicle: a.vehicle_text, note: a.note,
        ...intake!, why: `Lead created from the schedule. ${booked}`, userId: ctx.user.id, userName: ctx.user.name });
    });
    return { ok: true, leadId, leadCreated: !had };
  });

  app.patch('/api/schedule/:id', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!mayBook(ctx.caps)) return reply.code(403).send({ error: 'You can see the schedule but not change it.' });
    const id = Number((req.params as { id: string }).id);
    const b = req.body as Record<string, unknown>;

    const map: Record<string, string> = {
      startsAt: 'starts_at', durationMin: 'duration_min', customerName: 'customer_name',
      vehicleText: 'vehicle_text', phone: 'phone', note: 'note', kind: 'kind'
    };

    /**
     * A move has to answer the same questions a booking does.
     *
     * This wrote the new time and stopped — no hours, no daily limit, no check
     * of the person's own day — so every rule the shop sets could be walked
     * around by booking something legal and dragging the card. The guards are
     * re-run whenever anything they depend on moves: the time, the kind (which
     * decides which daily limit applies) or the duration.
     */
    const existing = await tqOne<RowDataPacket & {
      kind: Kind; starts_at: Date | string; duration_min: number;
      assigned_user_id: number | null; override_note: string | null;
      ro_id: number | null; lead_id: number | null; at_customer: number; at_address: string | null;
    }>(ctx.company!.id,
      `SELECT kind, starts_at, duration_min, assigned_user_id, override_note, ro_id, lead_id, at_customer, at_address
         FROM appointments WHERE id = ? AND cancelled_at IS NULL`, [id]);
    if (!existing) return reply.code(404).send({ error: 'That appointment no longer exists.' });

    let moveTo: string | null = null;
    let guardNote: string | null = null;

    if (b.startsAt !== undefined) {
      moveTo = wallClock(String(b.startsAt));
      if (!moveTo) return reply.code(400).send({ error: 'That date is not valid.' });
    }

    const kindNow = (b.kind === undefined ? existing.kind : b.kind) as Kind;
    if (!(KINDS as readonly string[]).includes(kindNow)) {
      return reply.code(400).send({ error: 'Unknown appointment type.' });
    }

    if (b.startsAt !== undefined || b.kind !== undefined || b.durationMin !== undefined) {
      /* The stored value is a clock face; the pool hands it back as a Date in
         UTC, so it is read back as a string rather than converted. */
      const whenNow = moveTo ?? storedWallClock(existing.starts_at);
      const guard = await scheduleGuards({
        cid: ctx.company!.id, tz: ctx.company!.timezone, kind: kindNow, when: whenNow,
        durationMin: Number(b.durationMin ?? existing.duration_min ?? 30),
        assignedUserId: existing.assigned_user_id,
        /* Its own row must not count against the day's limit or clash with
           itself when it is the thing being moved. */
        ignoreApptId: id,
        isOwner: isOwnerHere(ctx), override: !!b.override,
        moving: true
      });
      if ('refuse' in guard) return reply.code(409).send(guard.refuse);
      guardNote = guard.note;
    }

    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, col] of Object.entries(map)) {
      if (b[k] === undefined) continue;
      sets.push(`${col} = ?`);
      vals.push(k === 'startsAt' ? moveTo : b[k]);
    }
    /* Where it is, when the screen sent it or the type changed. */
    let elsewhere = false;
    if (b.atCustomer !== undefined || b.atAddress !== undefined || b.kind !== undefined) {
      const place = await readPlace(ctx.company!.id, kindNow,
        { atCustomer: b.atCustomer ?? existing.at_customer, atAddress: b.atAddress ?? existing.at_address }, { roId: existing.ro_id, leadId: existing.lead_id });
      if ('error' in place) return reply.code(400).send(place);
      elsewhere = atTheirs(kindNow, place.atCustomer) !== atTheirs(existing.kind, existing.at_customer) ||
        (atTheirs(kindNow, place.atCustomer) && (place.atAddress ?? place.file) !== (existing.at_address ?? place.file));
      sets.push('at_customer = ?', 'at_address = ?');
      vals.push(place.atCustomer, place.atAddress);
    }
    if (!sets.length) return reply.code(400).send({ error: 'Nothing to change' });

    /* Appended rather than replaced: a card moved onto somebody's day off and
       then moved again outside hours has two things worth explaining. */
    if (guardNote) {
      sets.push('override_note = ?');
      vals.push(((existing.override_note ? existing.override_note + ' ' : '') + guardNote).slice(0, 255));
    }

    /* A new time or place has not been confirmed by anybody. A new place is told to them again. */
    if (elsewhere) sets.push('told_for = NULL');
    if (elsewhere || (moveTo && moveTo !== storedWallClock(existing.starts_at))) {
      sets.push('confirm_state = NULL', 'confirm_at = NULL', 'confirm_by = NULL', 'asked_for = NULL', 'asked_how = NULL', 'flagged_for = NULL');
    }
    vals.push(id);
    await texec(ctx.company!.id, `UPDATE appointments SET ${sets.join(', ')} WHERE id = ?`, vals);
    pushAppointment(ctx.company!.id, id, 'save').catch(() => {});
    tellSoon(ctx.company!.id, id);
    return { ok: true, overrode: guardNote };
  });

  app.delete('/api/schedule/:id', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!mayBook(ctx.caps)) return reply.code(403).send({ error: 'You can see the schedule but not change it.' });

    const id = Number((req.params as { id: string }).id);
    if (!id) return reply.code(400).send({ error: 'No appointment id.' });

    const res = await texec(ctx.company!.id,
      'UPDATE appointments SET cancelled_at = NOW() WHERE id = ? AND cancelled_at IS NULL', [id]);

    // A cancel that quietly changed nothing is the bug we just fixed; say so
    // rather than returning ok and leaving the card on the board.
    if (!res.affectedRows) {
      const gone = await tqOne<RowDataPacket>(ctx.company!.id,
        'SELECT id, cancelled_at FROM appointments WHERE id = ?', [id]);
      if (!gone) return reply.code(404).send({ error: 'That appointment no longer exists.' });
      return { ok: true, alreadyCancelled: true };
    }

    pushAppointment(ctx.company!.id, id, 'cancel').catch(() => {});
    tellSoon(ctx.company!.id, id);
    return { ok: true };
  });

  /* ------------------------------------------------------ employee time off */

  /** Blocks in a window, for the scheduler's availability layer. */
  app.get('/api/time-off', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;

    const q = req.query as { from?: string; days?: string };
    const from = q.from && /^\d{4}-\d{2}-\d{2}$/.test(q.from) ? q.from : today();
    const days = Math.min(Math.max(Number(q.days ?? 60), 1), 366);

    const rows = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT id, user_id, display_name, starts_on, ends_on, start_time, end_time, reason,
             created_name, created_at
      FROM employee_time_off
      WHERE cancelled_at IS NULL
        AND starts_on < DATE_ADD(?, INTERVAL ? DAY) AND ends_on >= ?
      ORDER BY starts_on, display_name`, [from, days, from]);

    return { from, days, timeOff: rows, canEdit: isOwnerHere(ctx) };
  });

  /**
   * Block time out for someone. Owner only. A range of days, optionally
   * narrowed to hours within each day. Work already booked into the window
   * does not stop the block — it is listed back and can be overridden.
   */
  app.post('/api/time-off', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!isOwnerHere(ctx)) return reply.code(403).send({ error: 'Owner only' });

    const cid = ctx.company!.id;
    const b = req.body as OffBody;
    const chk = await checkOff(cid, b);
    if ('status' in chk) return reply.code(chk.status).send(chk.body);
    const { name, endsOn, startTime, endTime, booked } = chk;

    const res = await texec(cid, `
      INSERT INTO employee_time_off
        (user_id, display_name, starts_on, ends_on, start_time, end_time, reason,
         created_by, created_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [b.userId, name, b.startsOn, endsOn, startTime, endTime,
       (b.reason ?? '').slice(0, 120) || null, ctx.user.id, ctx.user.name]);

    if (booked.length) {
      await texec(cid, `
        INSERT INTO audit_log (user_id, user_name, entity, action, detail)
        VALUES (?, ?, 'time_off', 'booked over', ?)`,
        [ctx.user.id, ctx.user.name,
         JSON.stringify({ timeOffId: res.insertId, user: name, appointments: booked.map(a => a.id) })]);
    }

    return { ok: true, id: res.insertId, overrode: booked.length };
  });

  /**
   * Change a block in place. Same rules and the same clash check as making one,
   * so an edit cannot quietly move somebody off onto booked work. The row keeps
   * its id and who set it; the before and after go to the audit log.
   */
  app.patch('/api/time-off/:id', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!isOwnerHere(ctx)) return reply.code(403).send({ error: 'Owner only' });

    const cid = ctx.company!.id;
    const id = Number((req.params as { id: string }).id);
    const before = await tqOne<RowDataPacket>(cid,
      'SELECT * FROM employee_time_off WHERE id = ? AND cancelled_at IS NULL', [id]);
    if (!before) return reply.code(404).send({ error: 'That block is gone.' });

    const b = req.body as OffBody;
    const chk = await checkOff(cid, b);
    if ('status' in chk) return reply.code(chk.status).send(chk.body);
    const { name, endsOn, startTime, endTime, booked } = chk;

    await texec(cid, `
      UPDATE employee_time_off
      SET user_id = ?, display_name = ?, starts_on = ?, ends_on = ?,
          start_time = ?, end_time = ?, reason = ?
      WHERE id = ?`,
      [b.userId, name, b.startsOn, endsOn, startTime, endTime,
       (b.reason ?? '').slice(0, 120) || null, id]);

    await texec(cid, `
      INSERT INTO audit_log (user_id, user_name, entity, action, detail)
      VALUES (?, ?, 'time_off', ?, ?)`,
      [ctx.user.id, ctx.user.name, booked.length ? 'edited, booked over' : 'edited',
       JSON.stringify({
         timeOffId: id,
         before: {
           user: before.display_name, from: isoDay(before.starts_on as Date),
           to: isoDay(before.ends_on as Date), start: before.start_time, end: before.end_time,
           reason: before.reason
         },
         after: { user: name, from: b.startsOn, to: endsOn, start: startTime, end: endTime,
                  reason: b.reason || null },
         appointments: booked.map(a => a.id)
       })]);

    return { ok: true, id, overrode: booked.length };
  });

  /**
   * The shop's timezone, set by its owner. Everything that asks "what day is it
   * at the shop" reads this, so a change moves the meaning of shop hours, the
   * booking form's windows and every typed appointment time from here on. Times
   * already stored are instants and do not move. A location owns its own.
   */
  app.put('/api/shop/timezone', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!isOwnerHere(ctx)) return reply.code(403).send({ error: 'Owner only' });

    const tz = String((req.body as { timezone?: string }).timezone ?? '').trim();
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      if (!tz.includes('/')) throw new Error();
    } catch {
      return reply.code(400).send({ error: 'That is not a timezone this server knows.' });
    }

    const was = ctx.company!.timezone;
    if (was === tz) return { ok: true, timezone: tz };
    await mexec('UPDATE companies SET timezone = ? WHERE id = ?', [tz, ctx.company!.id]);
    await texec(ctx.company!.id, `
      INSERT INTO audit_log (user_id, user_name, entity, action, detail)
      VALUES (?, ?, 'company', 'timezone changed', ?)`,
      [ctx.user.id, ctx.user.name, JSON.stringify({ from: was, to: tz })]);
    return { ok: true, timezone: tz };
  });

  app.delete('/api/time-off/:id', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!isOwnerHere(ctx)) return reply.code(403).send({ error: 'Owner only' });

    const id = Number((req.params as { id: string }).id);
    const res = await texec(ctx.company!.id,
      'UPDATE employee_time_off SET cancelled_at = NOW() WHERE id = ? AND cancelled_at IS NULL', [id]);
    if (!res.affectedRows) return reply.code(404).send({ error: 'That block is already gone.' });
    return { ok: true };
  });
}

interface OffBody {
  userId: number; displayName?: string;
  startsOn: string; endsOn?: string;
  startTime?: string | null; endTime?: string | null;
  reason?: string; override?: boolean;
}

/** Validation and the booked-work clash list, shared by making and editing a block. */
async function checkOff(cid: number, b: OffBody): Promise<
  | { status: number; body: Record<string, unknown> }
  | { name: string; endsOn: string; startTime: string | null; endTime: string | null; booked: RowDataPacket[] }
> {
  if (!b.userId) return { status: 400, body: { error: 'Pick who is off.' } };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.startsOn ?? '')) {
    return { status: 400, body: { error: 'A first day is required.' } };
  }
  const endsOn = /^\d{4}-\d{2}-\d{2}$/.test(b.endsOn ?? '') ? b.endsOn! : b.startsOn;
  if (endsOn < b.startsOn) return { status: 400, body: { error: 'The last day is before the first.' } };

  const startTime = b.startTime || null;
  const endTime = b.endTime || null;
  if (startTime && endTime && endTime <= startTime) {
    return { status: 400, body: { error: 'The end time is before the start time.' } };
  }

  const staff = await tqOne<RowDataPacket & { display_name: string }>(cid,
    'SELECT display_name FROM staff WHERE user_id = ?', [b.userId]);
  const name = (b.displayName || staff?.display_name || 'Employee').slice(0, 120);

  // What is already booked inside the window, so the owner sees it before
  // committing rather than discovering it on the day.
  const booked = await tq<RowDataPacket[]>(cid, `
    SELECT a.id, a.kind, a.starts_at, a.customer_name
    FROM appointments a
    WHERE a.cancelled_at IS NULL AND a.assigned_user_id = ?
      AND DATE(a.starts_at) BETWEEN ? AND ?
      ${startTime && endTime ? 'AND TIME(a.starts_at) < ? AND TIME(a.starts_at) >= ?' : ''}
    ORDER BY a.starts_at`,
    startTime && endTime ? [b.userId, b.startsOn, endsOn, endTime, startTime]
                         : [b.userId, b.startsOn, endsOn]);

  if (booked.length && !b.override) {
    return {
      status: 409,
      body: {
        error: `${name} has ${booked.length} appointment${booked.length === 1 ? '' : 's'} ` +
          'inside that window.',
        conflict: true, canOverride: true,
        clashes: booked.map(a => ({
          id: a.id,
          text: `${KIND_LABEL[a.kind as Kind]} for ${a.customer_name} on ${isoDay(a.starts_at as Date)}`
        }))
      }
    };
  }
  return { name, endsOn, startTime, endTime, booked };
}

/**
 * Every shop-level rule a time has to pass, in one place: the shop's hours, the
 * daily limit for that kind, and the person's own day.
 *
 * It is one function because booking and moving are the same act, and they had
 * drifted into two different answers — the move path checked none of it, so a
 * shop's hours, its day limits and its time-off blocks were all enforced on the
 * way in and ignored the moment somebody dragged the card. Every rule here is
 * set at shop level (`shop_hours`, `shop_closures`, `shop_settings.cap_*`,
 * `employee_time_off`) and read from there rather than assumed.
 *
 * Warn-and-override rather than refuse outright, throughout: shops genuinely do
 * take a car in early as a favour, and a scheduler that makes that impossible
 * gets worked around with a note instead. What was overridden is returned as a
 * sentence to record on the appointment, so the day can be explained later.
 *
 * Returns either the refusal to send back or the note to keep — never both.
 */
export async function scheduleGuards(opts: {
  cid: number; tz: string; kind: Kind; when: string; durationMin: number;
  assignedUserId: number | null; ignoreApptId: number | null;
  isOwner: boolean; override: boolean; moving?: boolean;
}): Promise<{ refuse: Record<string, unknown> } | { note: string | null }> {
  const {
    cid, tz, kind, when, durationMin, assignedUserId,
    ignoreApptId, isOwner, override, moving
  } = opts;
  const day = when.slice(0, 10);
  const verb = moving ? 'Moved' : 'Booked';
  const said: string[] = [];

  /* The TIME, not just the day. An appointment at 9am has to mean 9am, and 9am
     on a day the shop is shut is not a time. The conversion into an instant is
     the shop timezone's job — `new Date(when)` reads it in the SERVER's zone,
     which put a 10am Plano booking at 5am and refused it as before opening. */
  const cal = await shopCalendar(cid, tz);
  const at = atShopWallClock(when, tz);
  const why = at ? closedReason(cal, at) : null;

  if (why) {
    if (!override) {
      const opens = at ? nextOpen(cal, at) : null;
      return {
        refuse: {
          error: `That time is outside shop hours — ${why}.`,
          outsideHours: true,
          canOverride: true,
          nextOpen: opens ? opens.toISOString() : null
        }
      };
    }
    said.push(`${verb} outside shop hours (${why}).`);
  }

  /* The day's limit for this kind. Owner-only override, as it has always been —
     a full day is the shop's own decision about how much work it can take. */
  const capRow = await tqOne<RowDataPacket & { setting_value: string }>(cid,
    'SELECT setting_value FROM shop_settings WHERE setting_key = ?', ['cap_' + kind]);
  const cap = Number(capRow?.setting_value ?? 0);

  if (cap > 0) {
    const [cnt] = await tq<RowDataPacket[]>(cid, `
      SELECT COUNT(*) AS n FROM appointments
      WHERE cancelled_at IS NULL AND kind = ? AND DATE(starts_at) = ?
        AND (? IS NULL OR id <> ?)`, [kind, day, ignoreApptId, ignoreApptId]);
    const used = Number(cnt.n ?? 0);

    if (used >= cap) {
      if (!isOwner || !override) {
        return {
          refuse: {
            error: `${day} is full for ${KIND_LABEL[kind].toLowerCase()}s — ${used} of ${cap} booked.`,
            full: true, used, cap,
            canOverride: isOwner
          }
        };
      }
      said.push(`${verb} past the daily limit of ${cap} (${used} already booked).`);
    }
  }

  /* The person's own day: their other bookings, and any time they are off. */
  if (assignedUserId) {
    const clashes = await conflictsFor(cid, assignedUserId, when, durationMin, ignoreApptId);
    if (clashes.length) {
      if (!override) {
        return {
          refuse: {
            error: clashes.map(c => c.text).join(' '),
            conflict: true, clashes, canOverride: true
          }
        };
      }
      said.push(clashes.map(c => c.text).join(' '));
    }
  }

  return { note: said.length ? said.join(' ').slice(0, 255) : null };
}

/**
 * The clock face of a `starts_at` the pool read back.
 *
 * Both pools run in UTC, so a DATETIME comes back as a Date whose UTC fields
 * ARE the stored wall clock. Reading it as a string keeps it that way; letting
 * it through `toLocaleString` or a bare `new Date()` comparison is what moved
 * saved times.
 */
function storedWallClock(v: Date | string): string {
  if (v instanceof Date) return v.toISOString().slice(0, 19).replace('T', ' ');
  return String(v).slice(0, 19).replace('T', ' ');
}

/**
 * Everything that collides with putting `userId` to work at `when`: their own
 * bookings and any time they are off. Returned as sentences, because the modal
 * that shows them is a warning the owner reads, not a machine check.
 */
async function conflictsFor(
  cid: number, userId: number, when: string, durationMin: number, ignoreApptId: number | null
): Promise<Array<{ kind: string; text: string }>> {
  const day = when.slice(0, 10);
  const out: Array<{ kind: string; text: string }> = [];

  const off = await tq<RowDataPacket[]>(cid, `
    SELECT display_name, starts_on, ends_on, start_time, end_time, reason
    FROM employee_time_off
    WHERE cancelled_at IS NULL AND ? BETWEEN starts_on AND ends_on
      AND (start_time IS NULL OR end_time IS NULL OR (TIME(?) >= start_time AND TIME(?) < end_time))`,
    [day, when, when]);

  for (const o of off) {
    out.push({
      kind: 'time_off',
      text: `${o.display_name} is off ${isoDay(o.starts_on as Date)}` +
        (isoDay(o.ends_on as Date) !== isoDay(o.starts_on as Date) ? ` to ${isoDay(o.ends_on as Date)}` : '') +
        (o.start_time ? ` (${String(o.start_time).slice(0, 5)}–${String(o.end_time).slice(0, 5)})` : '') +
        (o.reason ? ` — ${o.reason}` : '') + '.'
    });
  }

  const overlap = await tq<RowDataPacket[]>(cid, `
    SELECT id, kind, starts_at, duration_min, customer_name
    FROM appointments
    WHERE cancelled_at IS NULL AND assigned_user_id = ?
      AND (? IS NULL OR id <> ?)
      AND starts_at < DATE_ADD(?, INTERVAL ? MINUTE)
      AND DATE_ADD(starts_at, INTERVAL duration_min MINUTE) > ?`,
    [userId, ignoreApptId, ignoreApptId, when, durationMin, when]);

  for (const a of overlap) {
    out.push({
      kind: 'appointment',
      text: `Already booked: ${KIND_LABEL[a.kind as Kind]} for ${a.customer_name} at ` +
        `${wallTime(a.starts_at as Date)}.`
    });
  }

  return out;
}

function today(): string {
  return localDay(new Date());
}

/** A day built from a Date's own local fields — for dates this process made. */
function localDay(d: Date): string {
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

/*
 * The clock-face rule this file follows lives in `lib/shoptime.ts` as
 * `wallClock()`, shared with the lead booking path.
 */

/** The stored clock face of a DATETIME the pool read back as UTC. */
function wallTime(d: Date | string): string {
  return d instanceof Date ? d.toISOString().slice(11, 16) : String(d).slice(11, 16);
}

/** The stored day of a DATETIME the pool read back as UTC. */
function isoDay(d: Date | string): string {
  return d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
}
