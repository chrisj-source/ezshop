/**
 * Appointment confirmations. Built 30 Dec 2026, a0.8.46.
 *
 * The customer is told when an appointment is booked, moved or cancelled, and
 * asked to confirm 24 hours before, or straight away when it is closer than
 * that. By text where they agreed to texts, by email where they did not. One
 * nobody has confirmed is flagged to the staff 8 hours before.
 *
 * `tellCustomer` is safe to call any number of times: what has been said is on
 * the row, against the time it was said for. The routes call it as they save
 * and the sweep calls it every few minutes for what falls due.
 */
import crypto from 'node:crypto';
import { RowDataPacket } from 'mysql2/promise';
import { config } from '../config';
import { mq, mqOne } from '../db/master';
import { texec, tq, tqOne } from '../db/tenant';
import { companyFeatures } from '../middleware/context';
import { notify } from '../notify';
import { alreadyHere, SCHEDULED_SLOT } from './coming';
import { ConsentScope, mayContact, normalise } from './consent';
import { letter, sendMail } from './mail';
import { atShopWallClock } from './shophours';
import { shopWall } from './shoptime';
import { apptWord, atTheirs, ON_FILE } from './place';
import { fileOwner, holders, leadPeople, sendSms, smsReady } from './sms';
import { fill, shopFacts } from './sms-status';
import { suppressionState, unsubscribeUrl } from './suppression';

/** What a customer is asked about. An appraiser or a sublet is not theirs to confirm. */
export const CONFIRM_KINDS = ['drop', 'pickup', 'return', 'estimate'];
const word = (r: { kind: string; at_customer: number }) => apptWord(r.kind, r.at_customer);

export const ASK_LINE = 'Reply C to confirm or R to reschedule.';
const ASK_HOURS = 24;
export const FLAG_HOURS = 8;
/** The shop's clock: nobody is messaged before 8 AM or from 8 PM. */
const FROM_HOUR = 8, TO_HOUR = 20;

const TEN = (c: string) => `RIGHT(REGEXP_REPLACE(COALESCE(${c}, ''), '[^0-9]', ''), 10)`;
const AT = (c: string) => `DATE_FORMAT(a.${c}, '%Y-%m-%d %H:%i')`;

export interface Appt extends RowDataPacket {
  id: number; kind: string; at: string; ro_id: number | null; lead_id: number | null; customer_name: string;
  told: string | null; told_how: string | null; asked: string | null; asked_how: string | null;
  confirm_state: string | null; confirm_by: string | null; confirm_at: Date | null; flagged: string | null;
  phone_to: string | null; email_to: string | null; vehicle: string | null; ro_number: string | null; lead_number: string | null;
  at_customer: number; at_address: string | null; on_file_address: string | null;
  client_kind: string | null; assigned_user_id: number | null; created_at: Date;
}

const SELECT = `
  SELECT a.id, a.kind, ${AT('starts_at')} AS at, a.ro_id, a.lead_id, a.customer_name, a.assigned_user_id, a.created_at,
         ${AT('told_for')} AS told, a.told_how, ${AT('asked_for')} AS asked, a.asked_how, ${AT('flagged_for')} AS flagged,
         a.confirm_state, a.confirm_by, a.confirm_at, a.cancelled_at, a.at_customer, a.at_address, ${ON_FILE} AS on_file_address,
         COALESCE(NULLIF(a.phone, ''), NULLIF(l.phone, ''), c.phone) AS phone_to,
         COALESCE(NULLIF(a.email, ''), NULLIF(l.email, ''), NULLIF(c.email, ''),
           (SELECT MAX(f.email) FROM funnel_requests f WHERE f.appointment_id = a.id)) AS email_to,
         COALESCE(NULLIF(a.vehicle_text, ''), NULLIF(l.vehicle_text, ''), NULLIF(CONCAT_WS(' ', v.year, v.make, v.model), '')) AS vehicle,
         r.ro_number, l.lead_number, c.kind AS client_kind
    FROM appointments a
    LEFT JOIN leads l ON l.id = a.lead_id
    LEFT JOIN repair_orders r ON r.id = a.ro_id
    LEFT JOIN clients c ON c.id = r.client_id
    LEFT JOIN vehicles v ON v.id = r.vehicle_id`;

/**
 * Still worth asking about. Not one whose car is already here: a drop-off whose
 * file was opened from it has arrived once that file leaves Drop-off Scheduled.
 * A website drop-off the shop has not accepted is not an appointment yet.
 */
const LIVE = `a.cancelled_at IS NULL AND a.remind_1d = 1 AND a.kind IN ('${CONFIRM_KINDS.join("','")}')
  AND (l.id IS NULL OR (l.deleted_at IS NULL AND l.state <> 'lost' AND l.moved_to_company_id IS NULL))
  AND (r.id IS NULL OR (r.voided_at IS NULL AND r.closed_at IS NULL AND r.delivered_at IS NULL AND r.total_loss_at IS NULL AND r.cancelled_at IS NULL))
  AND NOT (a.kind = 'drop' AND r.id IS NOT NULL AND COALESCE(r.status_slot, '') <> '${SCHEDULED_SLOT}' AND r.opened_at >= a.created_at)
  AND NOT EXISTS (SELECT 1 FROM funnel_requests h WHERE h.appointment_id = a.id AND h.state = 'held')`;

/** A file opened at the door for the same phone number: they are here. */
async function notHere(cid: number, rows: Appt[]): Promise<Appt[]> {
  const ten = (r: Appt) => String(r.phone_to ?? '').replace(/\D/g, '').slice(-10);
  const open = rows.filter(r => r.kind === 'drop' && !r.ro_id);
  if (!open.length) return rows;
  const here = await alreadyHere(cid, open.map(ten));
  return rows.filter(r => !here.has(Number(r.id)));
}

async function upcoming(cid: number, tz: string, now: Date): Promise<Appt[]> {
  return notHere(cid, await tq<Appt[]>(cid, `${SELECT} WHERE ${LIVE} AND a.starts_at > ? ORDER BY a.starts_at, a.id LIMIT 1000`,
    [shopWall(tz, now)]));
}

const live = async (cid: number, id: number): Promise<Appt | null> => (await notHere(cid, await tq<Appt[]>(cid, `${SELECT} WHERE ${LIVE} AND a.id = ?`, [id])))[0] ?? null;

/* -------------------------------------------------------- what staff see */

export interface ConfirmView {
  state: 'confirmed' | 'reschedule' | 'call' | 'waiting' | 'booked';
  label: string; note: string | null; flagged: boolean;
}

function hoursTo(r: Appt, tz: string, now: Date): number {
  const t = atShopWallClock(r.at, tz);
  return t ? (t.getTime() - now.getTime()) / 3600_000 : -1;
}

export function viewOf(r: Appt, tz: string, now: Date = new Date()): ConfirmView {
  const near = hoursTo(r, tz, now) <= FLAG_HOURS;
  if (r.confirm_state === 'confirmed') return { state: 'confirmed', label: 'Confirmed', note: r.confirm_by, flagged: false };
  if (r.confirm_state === 'reschedule') return { state: 'reschedule', label: 'Wants another time', note: r.confirm_by, flagged: true };
  const asked = r.asked === r.at, told = r.told === r.at;
  if (asked ? r.asked_how !== 'sms' : told && (!r.told_how || r.told_how === 'email')) {
    const mail = (asked ? r.asked_how : r.told_how) === 'email';
    return { state: 'call', label: 'Call to confirm', note: mail ? 'Emailed. They have not agreed to texts.' : 'They could not be texted or emailed.', flagged: near };
  }
  if (asked) return { state: 'waiting', label: 'Not confirmed', note: 'Texted. No answer yet.', flagged: near };
  return { state: near ? 'call' : 'booked', label: near ? 'Call to confirm' : 'Not confirmed', note: near ? null : 'They are asked 24 hours before.', flagged: near };
}

export interface ConfirmItem extends ConfirmView {
  id: number; kind: string; at: string; roId: number | null; leadId: number | null;
  name: string; phone: string | null; vehicle: string | null; roNumber: string | null; leadNumber: string | null;
}

/** Every appointment still to come, with where its confirmation stands. */
export async function confirmations(cid: number, tz: string): Promise<ConfirmItem[]> {
  const now = new Date();
  return (await upcoming(cid, tz, now)).map(r => ({
    ...viewOf(r, tz, now), id: Number(r.id), kind: word(r), at: r.at, roId: r.ro_id ? Number(r.ro_id) : null, leadId: r.lead_id ? Number(r.lead_id) : null,
    name: r.customer_name, phone: r.phone_to, vehicle: r.vehicle, roNumber: r.ro_number, leadNumber: r.lead_number
  }));
}

/** The next one for each lead or file. */
export function nextBy(items: ConfirmItem[], key: 'roId' | 'leadId'): Map<number, ConfirmItem> {
  const out = new Map<number, ConfirmItem>();
  for (const i of items) if (i[key] && !out.has(i[key]!)) out.set(i[key]!, i);
  return out;
}

/* ------------------------------------------------------ telling customers */

const day = (at: string) => new Date(at.replace(' ', 'T') + ':00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
const clock = (at: string) => new Date(at.replace(' ', 'T') + ':00Z').toLocaleTimeString('en-US', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' });

/** Whose consent covers a car with no file yet. */
export async function scopeOf(cid: number, leadId: number | null, apptId: number | null): Promise<ConsentScope> {
  const more = leadId ? await tq<RowDataPacket[]>(cid, 'SELECT id FROM appointments WHERE lead_id = ?', [leadId]) : [];
  return { leadId, appointmentIds: [...more.map(r => Number(r.id)), ...(apptId ? [apptId] : [])] };
}

type Key = 'appt_booked' | 'appt_confirm' | 'appt_moved' | 'appt_cancelled';

async function reach(cid: number, r: Appt, key: Key, ask: boolean): Promise<'sms' | 'email' | 'off' | null> {
  if (r.client_kind === 'wholesale' || r.client_kind === 'insurance') return null;
  /* The demo shop's customers are made up. */
  if (await mqOne<RowDataPacket>('SELECT id FROM companies WHERE id = ? AND is_demo = 1', [cid])) return 'off';
  const on = new Map((await tq<RowDataPacket[]>(cid, "SELECT trigger_key, body FROM sms_templates WHERE enabled = 1 AND trigger_key IN (?, 'appt_confirm')", [key]))
    .map(t => [String(t.trigger_key), String(t.body)]));
  const asking = ask && on.has('appt_confirm');
  const body = on.get(key) ?? (asking ? on.get('appt_confirm') : undefined);
  if (!body) return 'off';

  const shop = await shopFacts(cid);
  /* The customer's address when the shop goes to them, never the shop's in its place. */
  const theirs = atTheirs(r.kind, r.at_customer);
  const addr = await tqOne<RowDataPacket>(cid, "SELECT setting_value FROM shop_settings WHERE setting_key = 'shop_address'").catch(() => null);
  const first = String(r.customer_name).trim().split(/\s+/)[0] ?? '';
  const text = fill(body, { ...shop, firstName: !first || first === 'Lead' ? 'there' : first, vehicle: r.vehicle || 'vehicle', ro: r.ro_number ?? '', pickupDate: '',
    appointment: word(r), date: day(r.at), time: clock(r.at), shopAddress: String(addr?.setting_value ?? ''),
    address: theirs ? r.at_address || r.on_file_address || '' : String(addr?.setting_value ?? '') });

  const dest = r.phone_to ? normalise('sms', r.phone_to) : '';
  if (dest.length === 10 && (await companyFeatures(cid)).includes('sms') && await smsReady(cid) && !(await suppressionState('sms', dest, cid)).suppressed) {
    const scope = r.ro_id ? null : await scopeOf(cid, r.lead_id ? Number(r.lead_id) : null, Number(r.id));
    if ((await mayContact(cid, 'sms', dest, 'transactional', r.ro_id, scope)).allowed) {
      const s = await sendSms(cid, dest, asking ? `${text}\n${ASK_LINE}` : text, { purpose: 'transactional', roId: r.ro_id, scope, triggerKey: key, sentByName: 'Automatic' });
      if (s.ok) return 'sms';
    }
  }

  if (!r.email_to) return null;
  const what = word(r)[0].toUpperCase() + word(r).slice(1);
  const title = `${what} with ${shop.shopName}: ${day(r.at)} at ${clock(r.at)}${key === 'appt_cancelled' ? ', cancelled' : ''}`;
  const l = letter(title, [text, ...(shop.shopPhone ? [`Questions? Call ${shop.shopName} at ${shop.shopPhone}.`] : [])],
    asking ? { label: 'Confirm or ask for another time', url: answerLink(cid, Number(r.id), r.at) } : undefined,
    unsubscribeUrl(cid, 'email', r.email_to), `You are getting this because of an appointment with ${shop.shopName}.`);
  const m = await sendMail({ to: r.email_to, subject: title, ...l, shopName: shop.shopName, companyId: cid, context: 'appointment' });
  return m.ok ? 'email' : null;
}

const waking = (tz: string, now: Date): boolean => { const h = Number(shopWall(tz, now).slice(11, 13)); return h >= FROM_HOUR && h < TO_HOUR; };

async function zoneOf(cid: number): Promise<string> {
  return String((await mqOne<RowDataPacket>('SELECT timezone FROM companies WHERE id = ?', [cid]))?.timezone || 'America/Chicago');
}

/** Say whatever is due about one appointment: booked, moved, cancelled, or asking them to confirm. */
export async function tellCustomer(cid: number, id: number, tz?: string): Promise<void> {
  const zone = tz ?? await zoneOf(cid), now = new Date();
  if (!waking(zone, now)) return;
  const r = await live(cid, id);
  if (!r) return tellCancelled(cid, id, zone, now);
  const left = hoursTo(r, zone, now);
  if (left <= 0) return;

  const tell = r.told !== r.at, ask = left <= ASK_HOURS && r.asked !== r.at && !r.confirm_state;
  if (!tell && !ask) return;
  /* Claimed before it is sent, so the sweep and a save at the same moment send one. */
  const got = await texec(cid, `UPDATE appointments SET told_for = starts_at${ask ? ', asked_for = starts_at, asked_at = NOW(), asked_how = NULL' : ''}
    WHERE id = ? AND starts_at = ? AND told_for <=> ? AND asked_for <=> ?`, [id, r.at, r.told, r.asked]);
  if (!got.affectedRows) return;
  const how = await reach(cid, r, !tell ? 'appt_confirm' : r.told ? 'appt_moved' : 'appt_booked', ask);
  const askedHow = ask && (how === 'sms' || how === 'email') && await asksOn(cid) ? how : null;
  await texec(cid, `UPDATE appointments SET told_how = ${tell ? '?' : 'COALESCE(told_how, ?)'}${ask ? ', asked_how = ?' : ''} WHERE id = ? AND starts_at = ?`,
    [how, ...(ask ? [askedHow] : []), id, r.at]);
}

const asksOn = async (cid: number): Promise<boolean> => !!await tqOne<RowDataPacket>(cid, "SELECT 1 AS x FROM sms_templates WHERE trigger_key = 'appt_confirm' AND enabled = 1");

async function tellCancelled(cid: number, id: number, tz: string, now: Date): Promise<void> {
  const r = await tqOne<Appt>(cid, `${SELECT} WHERE a.id = ? AND a.cancelled_at IS NOT NULL AND a.cancel_told = 0 AND a.remind_1d = 1
    AND a.told_how IN ('sms', 'email', 'web') AND a.starts_at > ?`, [id, shopWall(tz, now)]);
  if (!r) return;
  const got = await texec(cid, 'UPDATE appointments SET cancel_told = 1 WHERE id = ? AND cancel_told = 0', [id]);
  if (got.affectedRows) await reach(cid, r, 'appt_cancelled', false);
}

/** Fire and forget from a route: a text that fails must not lose the booking. */
export function tellSoon(cid: number, id: number | null | undefined): void {
  if (id) void tellCustomer(cid, Number(id)).catch(() => undefined);
}

/** The website form's own letter already said it. */
export async function toldByWeb(cid: number, id: number): Promise<void> {
  await texec(cid, "UPDATE appointments SET told_for = starts_at, told_how = 'web' WHERE id = ? AND told_for IS NULL", [id]);
}

/* A different address is news to them even at the same time, so it is said again. */
const SAME_PLACE = 'n.at_customer = o.at_customer AND n.at_address <=> o.at_address';

/** Moved by booking a new one and cancelling the old: the customer hears one thing, that it moved. */
export async function carryOver(cid: number, oldId: number, newId: number): Promise<void> {
  await texec(cid, `UPDATE appointments n JOIN appointments o ON o.id = ? SET n.told_for = IF(${SAME_PLACE}, o.told_for, NULL), n.told_how = o.told_how, n.email = COALESCE(n.email, o.email), o.cancel_told = 1
    WHERE n.id = ?`, [oldId, newId]);
  /* The same time again, booked as something else: what they said still stands. */
  await texec(cid, `UPDATE appointments n JOIN appointments o ON o.id = ? SET n.asked_for = o.asked_for, n.asked_how = o.asked_how, n.asked_at = o.asked_at,
      n.confirm_state = o.confirm_state, n.confirm_at = o.confirm_at, n.confirm_by = o.confirm_by, n.flagged_for = o.flagged_for
    WHERE n.id = ? AND n.starts_at = o.starts_at AND ${SAME_PLACE}`, [oldId, newId]);
}

/** The customer has now agreed to texts. Anything they could not be told by text is sent. */
export async function consentGiven(cid: number, where: { leadId?: number | null; apptId?: number | null; roId?: number | null }): Promise<void> {
  const [col, v] = where.roId ? ['ro_id', where.roId] : where.leadId ? ['lead_id', where.leadId] : ['id', where.apptId];
  if (!v) return;
  const rows = await tq<RowDataPacket[]>(cid, `SELECT id FROM appointments WHERE ${col} = ? AND cancelled_at IS NULL AND starts_at > ?`, [v, shopWall(await zoneOf(cid))]);
  for (const r of rows) {
    await texec(cid, 'UPDATE appointments SET told_for = NULL WHERE id = ? AND told_for IS NOT NULL AND told_how IS NULL', [r.id]);
    await texec(cid, "UPDATE appointments SET asked_for = NULL WHERE id = ? AND asked_for IS NOT NULL AND (asked_how IS NULL OR asked_how = 'email') AND confirm_state IS NULL", [r.id]);
    await tellCustomer(cid, Number(r.id));
  }
}

/* ----------------------------------------------------------- the answer */

/** Who hears that a customer has not confirmed, or wants another time. */
async function people(cid: number, r: Appt): Promise<number[]> {
  const out = new Set([...await holders(cid, ['front_office']), ...await leadPeople(cid, r.lead_id)]);
  if (r.assigned_user_id) out.add(Number(r.assigned_user_id));
  if (r.ro_id) {
    const own = await fileOwner(cid, Number(r.ro_id));
    if (own) out.add(own);
    for (const s of await tq<RowDataPacket[]>(cid, "SELECT user_id FROM ro_assignments WHERE ro_id = ? AND position_key = 'sales' AND user_id IS NOT NULL", [r.ro_id]).catch(() => [])) out.add(Number(s.user_id));
  }
  return [...out];
}

const about = (r: Appt) => `${r.customer_name}, ${word(r)} ${day(r.at)} at ${clock(r.at)}`;

async function tellStaff(cid: number, r: Appt, title: string, body: string, key: string): Promise<void> {
  await notify({ companyId: cid, event: 'appt.confirm', roId: r.ro_id, leadId: r.ro_id ? null : r.lead_id, title, body,
    directUserIds: await people(cid, r), onlyDirect: true, dedupeKey: `appt:${key}:${r.id}:${r.at}` });
}

/** Record where it stands, by whoever said it. */
export async function setAnswer(cid: number, id: number, state: 'confirmed' | 'reschedule' | null, by: string, user?: { id: number; name: string } | null): Promise<Appt | null> {
  const r = await tqOne<Appt>(cid, `${SELECT} WHERE a.id = ? AND a.cancelled_at IS NULL`, [id]);
  if (!r) return null;
  if (r.confirm_state === state) return r;
  await texec(cid, 'UPDATE appointments SET confirm_state = ?, confirm_at = IF(? IS NULL, NULL, NOW()), confirm_by = ? WHERE id = ?', [state, state, state && by.slice(0, 120), id]);
  const said = `${word(r)[0].toUpperCase() + word(r).slice(1)} ${day(r.at)} at ${clock(r.at)}: ` +
    (state === 'confirmed' ? `confirmed. ${by}.` : state === 'reschedule' ? `the customer wants another time. ${by}.` : 'no longer marked as confirmed.');
  if (r.ro_id) await texec(cid, "INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)", [r.ro_id, said, user?.id ?? null, user?.name ?? 'Easy Shop']);
  else if (r.lead_id) await texec(cid, "INSERT INTO lead_events (lead_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)", [r.lead_id, said, user?.id ?? null, user?.name ?? 'Easy Shop']);
  if (state === 'reschedule' && !user) await tellStaff(cid, r, `Wants another time: ${r.customer_name}`, `${about(r)}. Call them to set a new time.`, 'moved');
  return r;
}

const YES = new Set(['c', 'confirm', 'confirmed', 'yesconfirm', 'yesconfirmed', 'iconfirm']);
const NO = new Set(['r', 'reschedule', 'needtoreschedule', 'ineedtoreschedule', 'pleasereschedule']);
/* Plain words answer whatever we texted last, so they count only when that was the appointment. */
const SOFT_YES = new Set(['yes', 'y', 'yep', 'yeah', 'ok', 'okay', 'yesillbethere', 'illbethere', 'yeswillbethere']);
const SOFT_NO = new Set(['no', 'n', 'nope', 'cantmakeit', 'icantmakeit']);

/** A reply that answers the question. True when nobody on the staff needs to read it. */
export async function customerAnswered(cid: number, dest: string, body: string, messageId: number): Promise<boolean> {
  const word = body.toLowerCase().replace(/[^a-z]/g, '');
  const soft = SOFT_YES.has(word) || SOFT_NO.has(word);
  const yes = YES.has(word) || SOFT_YES.has(word), no = NO.has(word) || SOFT_NO.has(word);
  if (!yes && !no) return false;
  if (soft) {
    const last = await tqOne<RowDataPacket>(cid, `SELECT trigger_key FROM sms_messages WHERE destination = ? AND direction = 'out' AND state NOT IN ('refused','failed')
      ORDER BY created_at DESC, id DESC LIMIT 1`, [dest]);
    if (!['appt_booked', 'appt_confirm', 'appt_moved'].includes(String(last?.trigger_key ?? ''))) return false;
  }
  const a = await tqOne<RowDataPacket>(cid, `SELECT a.id FROM appointments a LEFT JOIN leads l ON l.id = a.lead_id LEFT JOIN repair_orders r ON r.id = a.ro_id LEFT JOIN clients c ON c.id = r.client_id
     WHERE a.cancelled_at IS NULL AND a.asked_for = a.starts_at AND a.asked_how = 'sms' AND a.starts_at > ?
       AND ${TEN("COALESCE(NULLIF(a.phone, ''), NULLIF(l.phone, ''), c.phone)")} = ?
     ORDER BY a.confirm_state IS NULL DESC, a.asked_at DESC, a.id DESC LIMIT 1`, [shopWall(await zoneOf(cid)), dest]);
  if (!a) return false;
  await setAnswer(cid, Number(a.id), yes ? 'confirmed' : 'reschedule', 'By text');
  if (yes) await texec(cid, 'UPDATE sms_messages SET read_at = NOW() WHERE id = ?', [messageId]);
  return true;
}

/** Twilio could not deliver it, a landline for one. Somebody has to call. */
export async function sendFailed(cid: number, messageId: number): Promise<void> {
  const m = await tqOne<RowDataPacket>(cid, "SELECT destination, created_at FROM sms_messages WHERE id = ? AND trigger_key LIKE 'appt\\_%'", [messageId]);
  if (!m) return;
  for (const w of ['told', 'asked']) {
    await texec(cid, `UPDATE appointments a LEFT JOIN leads l ON l.id = a.lead_id LEFT JOIN repair_orders r ON r.id = a.ro_id LEFT JOIN clients c ON c.id = r.client_id
        SET a.${w}_how = NULL WHERE a.${w}_how = 'sms' AND a.${w}_for = a.starts_at AND a.confirm_state IS NULL
        AND ${TEN("COALESCE(NULLIF(a.phone, ''), NULLIF(l.phone, ''), c.phone)")} = ?`, [m.destination]);
  }
}

/* ------------------------------------------------------- the email link */

const signed = (cid: number, id: number, at: string): string =>
  crypto.createHmac('sha256', config.cookieSecret).update(`appointment|${cid}|${id}|${at}`).digest('base64url').slice(0, 24);

/** Signed for the time it was sent about, so an old email cannot confirm a new time. */
export function answerLink(cid: number, id: number, at: string): string {
  return `${config.appUrl}/a/${cid.toString(36)}.${id.toString(36)}.${signed(cid, id, at)}`;
}

export async function readAnswerLink(code: string): Promise<{ cid: number; a: Appt; what: string; day: string; time: string; shop: { shopName: string; shopPhone: string }; past: boolean } | null> {
  const m = /^([0-9a-z]{1,8})\.([0-9a-z]{1,10})\.([A-Za-z0-9_-]{24})$/.exec(code);
  if (!m) return null;
  const cid = parseInt(m[1], 36), id = parseInt(m[2], 36);
  if (!await mqOne<RowDataPacket>("SELECT id FROM companies WHERE id = ? AND status IN ('trial','active')", [cid])) return null;
  const a = await tqOne<Appt>(cid, `${SELECT} WHERE a.id = ? AND a.cancelled_at IS NULL`, [id]).catch(() => null);
  if (!a || !CONFIRM_KINDS.includes(a.kind) || !crypto.timingSafeEqual(Buffer.from(m[3]), Buffer.from(signed(cid, id, a.at)))) return null;
  return { cid, a, what: word(a), day: day(a.at), time: clock(a.at), shop: await shopFacts(cid), past: a.at <= shopWall(await zoneOf(cid)) };
}

/* ------------------------------------------------------------ the sweep */

export async function sweepAppointments(now: Date = new Date()): Promise<void> {
  const shops = await mq<Array<RowDataPacket & { id: number; timezone: string }>>(`SELECT c.id, c.timezone FROM companies c
    JOIN company_databases d ON d.company_id = c.id WHERE c.status IN ('trial','active')`);
  for (const s of shops) {
    if (!(await companyFeatures(s.id)).includes('sched')) continue;
    try {
      const tz = s.timezone || 'America/Chicago';
      for (const r of await upcoming(s.id, tz, now)) {
        const left = hoursTo(r, tz, now);
        if (r.told !== r.at || (left <= ASK_HOURS && r.asked !== r.at && !r.confirm_state)) await tellCustomer(s.id, Number(r.id), tz);
        if (left > 0 && left <= FLAG_HOURS && !r.confirm_state && r.flagged !== r.at) {
          const got = await texec(s.id, 'UPDATE appointments SET flagged_for = starts_at WHERE id = ? AND NOT (flagged_for <=> starts_at) AND confirm_state IS NULL', [r.id]);
          if (got.affectedRows) await tellStaff(s.id, r, `Call to confirm: ${r.customer_name}`, `${about(r)}. They have not confirmed.${r.phone_to ? ` Call ${r.phone_to}.` : ''}`, 'call');
        }
      }
      if (!waking(tz, now)) continue;
      for (const r of await tq<RowDataPacket[]>(s.id, `SELECT id FROM appointments WHERE cancelled_at > DATE_SUB(NOW(), INTERVAL 1 DAY) AND cancel_told = 0
          AND told_how IN ('sms','email','web') AND starts_at > ? LIMIT 200`, [shopWall(tz, now)])) await tellCustomer(s.id, Number(r.id), tz);
    } catch (e) {
      /* One shop's trouble must not stop the next one's reminders. */
      console.error('appointment sweep', s.id, (e as Error).message);
    }
  }
}

export function startAppointments(): void {
  let busy = false;
  const tick = (): void => {
    if (busy) return;
    busy = true;
    void sweepAppointments().catch(e => console.error('appointment sweep', (e as Error).message)).finally(() => { busy = false; });
  };
  setInterval(tick, 5 * 60 * 1000).unref();
  setTimeout(tick, 75 * 1000).unref();
}
