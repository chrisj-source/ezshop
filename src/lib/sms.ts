import crypto from 'node:crypto';
import { RowDataPacket } from 'mysql2/promise';
import { config } from '../config';
import { mexec, mq, mqOne } from '../db/master';
import { texec, tq, tqOne } from '../db/tenant';
import { notify } from '../notify';
import { companyFeatures } from '../middleware/context';
import { seal, unseal } from './secretbox';
import { customerAnswered, sendFailed } from './confirm';
import { ConsentScope, mayContact, normalise } from './consent';
import { suppressionState, noteSuppressionHit, suppress, release } from './suppression';

/**
 * Text messages, over each shop's own Twilio account.
 *
 * `sendSms` is the only way out, and it runs the same gates as mail: the
 * feature is on, the account is verified, consent allows it (`mayContact`), and
 * the number is not suppressed. Both of the last two must pass — they are
 * different facts. A refused send is a row with its reason, never retried.
 *
 * Every message carries a STOP line appended here, not typed, so it cannot be
 * edited off. STOP in reply revokes through `suppress()`.
 */

export const API = 'https://api.twilio.com/2010-04-01';
export const STOP_LINE = 'Reply STOP to opt out.';
export const STOP_WORDS = new Set(['stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit', 'revoke', 'optout']);
export const START_WORDS = new Set(['start', 'unstop']);

export interface Account {
  company_id: number; account_sid: string; auth_token_sealed: string; auth_token_last4: string;
  sender_kind: 'number' | 'service' | null; sender: string | null; account_name: string | null;
  verified_at: Date | null; last_error: string | null; updated_at: Date;
}

export async function account(companyId: number): Promise<Account | null> {
  return (await mqOne<RowDataPacket & Account>('SELECT * FROM company_sms WHERE company_id = ?', [companyId])) ?? null;
}

/** What a screen may see. The token never leaves; its last four do. */
export async function smsSummary(companyId: number) {
  const a = await account(companyId);
  return {
    configured: !!a,
    accountSid: a?.account_sid ?? null,
    tokenLast4: a?.auth_token_last4 ?? null,
    senderKind: a?.sender_kind ?? null,
    sender: a?.sender ?? null,
    accountName: a?.account_name ?? null,
    verifiedAt: a?.verified_at ?? null,
    lastError: a?.last_error ?? null,
    keyMissing: !config.credentialsKey,
    inboundUrl: `${config.appUrl.replace(/\/$/, '')}/api/sms/twilio/inbound/${companyId}`,
    statusUrl: `${config.appUrl.replace(/\/$/, '')}/api/sms/twilio/status/${companyId}`
  };
}

export async function smsReady(companyId: number): Promise<boolean> {
  const a = await account(companyId);
  return !!(a && a.verified_at && a.sender);
}

/** Save or replace credentials. Any change clears verification. */
export async function saveAccount(companyId: number, b: {
  accountSid?: string; authToken?: string; senderKind?: 'number' | 'service'; sender?: string;
}, actor: number): Promise<void> {
  const cur = await account(companyId);
  const sid = (b.accountSid ?? cur?.account_sid ?? '').trim();
  if (!/^AC[0-9a-f]{32}$/i.test(sid)) throw new Error('The Account SID starts AC and is 34 characters.');
  const token = b.authToken?.trim();
  if (!cur && !token) throw new Error('The Auth Token is required.');
  if (token && !/^[0-9a-f]{32}$/i.test(token)) throw new Error('The Auth Token is 32 characters, letters a–f and digits.');

  let kind = b.senderKind ?? cur?.sender_kind ?? null;
  let sender = b.sender !== undefined ? b.sender.trim() : (cur?.sender ?? null);
  if (sender === '') { sender = null; kind = null; }
  if (sender && kind === 'service' && !/^MG[0-9a-f]{32}$/i.test(sender)) {
    throw new Error('A Messaging Service SID starts MG and is 34 characters.');
  }
  if (sender && kind === 'number') {
    sender = e164(sender);
    if (!sender) throw new Error('That sending number does not look like a phone number.');
  }

  const sealed = token ? seal(token) : cur!.auth_token_sealed;
  const last4 = token ? token.slice(-4) : cur!.auth_token_last4;
  await mexec(`
    INSERT INTO company_sms (company_id, account_sid, auth_token_sealed, auth_token_last4, sender_kind, sender, updated_by, verified_at, last_error)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)
    ON DUPLICATE KEY UPDATE account_sid = VALUES(account_sid), auth_token_sealed = VALUES(auth_token_sealed),
      auth_token_last4 = VALUES(auth_token_last4), sender_kind = VALUES(sender_kind), sender = VALUES(sender),
      updated_by = VALUES(updated_by), verified_at = NULL, last_error = NULL`,
    [companyId, sid, sealed, last4, kind, sender, actor]);
}

export async function removeAccount(companyId: number): Promise<void> {
  await mexec('DELETE FROM company_sms WHERE company_id = ?', [companyId]);
}

export async function twilio(a: Account, method: 'GET' | 'POST', url: string, form?: Record<string, string>) {
  const auth = Buffer.from(`${a.account_sid}:${unseal(a.auth_token_sealed)}`).toString('base64');
  const res = await fetch(url, {
    method,
    headers: { authorization: `Basic ${auth}`,
      ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
    body: form ? new URLSearchParams(form) : undefined
  });
  const json = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) {
    const msg = String(json.message ?? `Twilio answered ${res.status}`);
    throw Object.assign(new Error(msg), { status: res.status, code: json.code });
  }
  return json;
}

/**
 * Check the credentials against Twilio and list what this account can send
 * from, so the sender is picked rather than typed.
 */
export async function verifyAccount(companyId: number) {
  const a = await account(companyId);
  if (!a) throw new Error('No Twilio account saved for this shop.');
  try {
    const acct = await twilio(a, 'GET', `${API}/Accounts/${a.account_sid}.json`);
    if (acct.status !== 'active') throw new Error(`Twilio says this account is ${acct.status}.`);
    const nums = await twilio(a, 'GET', `${API}/Accounts/${a.account_sid}/IncomingPhoneNumbers.json?PageSize=50`);
    const svcs = await twilio(a, 'GET', 'https://messaging.twilio.com/v1/Services?PageSize=50').catch(() => ({ services: [] }));
    const numbers = ((nums.incoming_phone_numbers ?? []) as Array<Record<string, unknown>>)
      .filter(n => (n.capabilities as Record<string, boolean> | undefined)?.sms !== false)
      .map(n => ({ value: String(n.phone_number), label: String(n.friendly_name ?? n.phone_number) }));
    const services = ((svcs.services ?? []) as Array<Record<string, unknown>>)
      .map(s => ({ value: String(s.sid), label: String(s.friendly_name ?? s.sid) }));

    /* Verified only once a sender is chosen and still belongs to the account. */
    const senderOk = !!a.sender && (a.sender_kind === 'number'
      ? numbers.some(n => n.value === a.sender)
      : services.some(s => s.value === a.sender));
    await mexec('UPDATE company_sms SET account_name = ?, verified_at = ?, last_error = ? WHERE company_id = ?',
      [String(acct.friendly_name ?? '').slice(0, 120), senderOk ? new Date() : null,
       a.sender && !senderOk ? 'The chosen sender is not on this Twilio account.' : null, companyId]);
    return { ok: true, accountName: acct.friendly_name, numbers, services, senderOk };
  } catch (e) {
    const msg = (e as { status?: number }).status === 401
      ? 'Twilio refused the Account SID and Auth Token.' : (e as Error).message;
    await mexec('UPDATE company_sms SET verified_at = NULL, last_error = ? WHERE company_id = ?',
      [msg.slice(0, 255), companyId]);
    throw new Error(msg);
  }
}

/** US numbers only for now: ten digits, or eleven starting 1. */
export function e164(phone: string): string | null {
  const d = String(phone ?? '').replace(/\D/g, '');
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith('1')) return `+${d}`;
  return null;
}

export interface SendResult { ok: boolean; id: number | null; state: string; reason: string | null }

/**
 * The only way a text leaves. `purpose` is the consent question asked;
 * 'test' skips consent (platform admin sending to its own phone) but never
 * suppression.
 */
export async function sendSms(companyId: number, to: string, body: string, opts: {
  purpose: 'transactional' | 'marketing' | 'test' | 'staff' | 'requested'; roId?: number | null; sentBy?: number | null;
  sentByName?: string | null; triggerKey?: string | null;
  /** No file yet: whose consent covers it. */
  scope?: ConsentScope | null;
}): Promise<SendResult> {
  const dest = normalise('sms', to);
  const text = `${body.trim()}\n${STOP_LINE}`;

  const refuse = async (reason: string): Promise<SendResult> => {
    const r = await texec(companyId, `INSERT INTO sms_messages (direction, ro_id, destination, body, purpose, trigger_key, state, reason, sent_by, sent_by_name)
      VALUES ('out', ?, ?, ?, ?, ?, 'refused', ?, ?, ?)`,
      [opts.roId ?? null, dest || String(to).slice(0, 20), text, opts.purpose, opts.triggerKey ?? null,
       reason.slice(0, 255), opts.sentBy ?? null, opts.sentByName ?? null]);
    return { ok: false, id: r.insertId ?? null, state: 'refused', reason };
  };

  const toE164 = e164(to);
  if (!toE164) return refuse('Not a US mobile number.');
  if (!(await companyFeatures(companyId)).includes('sms')) return refuse('Text messaging is off for this shop.');
  const a = await account(companyId);
  if (!a || !a.verified_at || !a.sender) return refuse('This shop\'s Twilio account is not verified.');

  const sup = await suppressionState('sms', dest, companyId);
  if (sup.suppressed) {
    await noteSuppressionHit(companyId, 'sms', dest, `sms ${opts.purpose}`);
    return refuse('This number replied STOP.');
  }
  /* 'staff' is the shop texting its own people (owner, accounting) on their own
     numbers, set by the owner in Admin. Not a customer, so no consent record;
     STOP from that phone is still honoured above, like every number. */
  /* 'requested' is one text the customer asked for on the shop's own screen a
     moment ago (the Google review link on a vehicle return). The tap is the
     consent, and it covers that one message. The caller also requires a live
     consent on record for the number, so a customer who never had texts on is
     never asked. STOP above still wins. */
  if (opts.purpose !== 'test' && opts.purpose !== 'staff' && opts.purpose !== 'requested') {
    const c = await mayContact(companyId, 'sms', dest, opts.purpose, opts.roId ?? null, opts.scope);
    if (!c.allowed) return refuse(c.reason ?? 'No consent on record for this number.');
  }

  const row = await texec(companyId, `INSERT INTO sms_messages (direction, ro_id, destination, body, purpose, trigger_key, state, sent_by, sent_by_name)
    VALUES ('out', ?, ?, ?, ?, ?, 'queued', ?, ?)`,
    [opts.roId ?? null, dest, text, opts.purpose, opts.triggerKey ?? null, opts.sentBy ?? null, opts.sentByName ?? null]);
  const id = row.insertId;

  try {
    const form: Record<string, string> = {
      To: toE164, Body: text,
      StatusCallback: (await smsSummary(companyId)).statusUrl
    };
    if (a.sender_kind === 'service') form.MessagingServiceSid = a.sender; else form.From = a.sender;
    const m = await twilio(a, 'POST', `${API}/Accounts/${a.account_sid}/Messages.json`, form);
    await texec(companyId, `UPDATE sms_messages SET state = 'sent', twilio_sid = ? WHERE id = ?`, [String(m.sid), id]);
    return { ok: true, id, state: 'sent', reason: null };
  } catch (e) {
    const msg = (e as Error).message.slice(0, 255);
    await texec(companyId, `UPDATE sms_messages SET state = 'failed', reason = ? WHERE id = ?`, [msg, id]);
    /* 21610: Twilio already holds this number as opted out. Write it down here too. */
    if ((e as { code?: number }).code === 21610) {
      await suppress(companyId, 'sms', dest, { reason: 'stop', source: 'reply', note: 'Twilio 21610' });
    }
    return { ok: false, id, state: 'failed', reason: msg };
  }
}

/* --------------------------------------------------------------- webhooks */

/** Twilio's signature: HMAC-SHA1 over URL + sorted params, keyed by the token. */
export async function signatureOk(companyId: number, url: string, params: Record<string, string>, sig: string): Promise<boolean> {
  const a = await account(companyId);
  if (!a || !sig) return false;
  const data = url + Object.keys(params).sort().map(k => k + params[k]).join('');
  const want = crypto.createHmac('sha1', unseal(a.auth_token_sealed)).update(data, 'utf8').digest('base64');
  const x = Buffer.from(want), y = Buffer.from(sig);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * A text from a customer. STOP revokes through `suppress()`; START is the
 * customer's own act on their own phone and releases. Twilio's Advanced
 * Opt-Out sends the carrier-required replies for STOP, START and HELP, so
 * nothing is answered from here.
 */
export async function receiveSms(at: number, from: string, body: string, sid: string): Promise<void> {
  const dest = normalise('sms', from);
  const word = body.trim().toLowerCase().replace(/[^a-z]/g, '');
  const shops = await sharingNumber(at);
  /* A retry must not land at a second location because one of them texted in between. */
  const group = await groupShops(at);
  if (sid && group.length > 1) {
    for (const s of group) if (await tqOne<RowDataPacket>(s, 'SELECT id FROM sms_messages WHERE twilio_sid = ?', [sid]).catch(() => null)) return;
  }
  /* STOP and START stay with the number they were said to. */
  const companyId = STOP_WORDS.has(word) || START_WORDS.has(word) ? await shopForReply(shops, dest) : await homeForReply(shops, group, dest);
  const roId = await fileForNumber(companyId, dest);
  const ins = await texec(companyId, `INSERT IGNORE INTO sms_messages (direction, ro_id, destination, body, purpose, state, twilio_sid)
    VALUES ('in', ?, ?, ?, 'reply', 'received', ?)`, [roId, dest, body.slice(0, 1600), sid || null]);
  /* Twilio retries a webhook it thinks failed; the sid makes a retry a no-op. */
  if (!ins.affectedRows) return;

  if (STOP_WORDS.has(word)) {
    for (const s of shops) await suppress(s, 'sms', dest, { reason: 'stop', source: 'reply' });
  } else if (START_WORDS.has(word)) {
    for (const s of shops) await release(s, 'sms', dest, null);
  } else if (await customerAnswered(companyId, dest, body, ins.insertId).catch(() => false)) return;
  await notifyReply(companyId, roId, dest, body).catch(() => undefined);
}

/**
 * Locations of one account can send from the same Twilio number, and Twilio hands every
 * reply to that number to one of them. This shop first, then the others that send from
 * it. STOP is said to the number, so it is obeyed at all of them.
 */
export async function sharingNumber(companyId: number): Promise<number[]> {
  const rows = await mq<Array<RowDataPacket & { id: number }>>(`
    SELECT c.id FROM company_sms me JOIN companies h ON h.id = me.company_id
      JOIN companies c ON c.group_id = h.group_id AND c.id <> h.id AND c.status IN ('trial','active')
      JOIN company_sms o ON o.company_id = c.id AND o.account_sid = me.account_sid AND o.sender = me.sender
     WHERE me.company_id = ? AND me.sender IS NOT NULL ORDER BY c.id`, [companyId]);
  return [companyId, ...rows.map(r => Number(r.id))];
}

/**
 * Which of those locations a reply is for: the one that texted this customer last,
 * failing that one with an open file for the number, failing that the one Twilio told.
 */
export async function shopForReply(shops: number[], dest: string, before: Date | null = null): Promise<number> {
  if (shops.length < 2 || !dest) return shops[0];
  let best: { shop: number; at: number } | null = null;
  for (const shop of shops) {
    const r = await tqOne<RowDataPacket & { at: Date | null }>(shop, `
      SELECT MAX(created_at) AS at FROM sms_messages WHERE destination = ? AND direction = 'out'
         AND state NOT IN ('refused','failed') AND purpose <> 'staff'${before ? ' AND created_at <= ?' : ''}`,
      before ? [dest, before] : [dest]).catch(() => null);
    const at = r?.at ? new Date(r.at).getTime() : 0;
    if (at && (!best || at > best.at)) best = { shop, at };
  }
  if (best) return best.shop;
  for (const shop of shops) if (await openFileFor(shop, dest)) return shop;
  for (const shop of shops) if (await fileForNumber(shop, dest)) return shop;
  return shops[0];
}

const TEN = (col: string) => `RIGHT(REGEXP_REPLACE(COALESCE(${col}, ''), '[^0-9]', ''), 10)`;

async function customerFile(companyId: number, dest: string, open: boolean): Promise<number | null> {
  const r = await tqOne<RowDataPacket & { id: number }>(companyId, `
    SELECT r.id FROM repair_orders r JOIN clients c ON c.id = r.client_id
     WHERE r.voided_at IS NULL ${open ? 'AND r.closed_at IS NULL' : ''}
       AND (${TEN('c.phone')} = ? OR ${TEN('c.phone2')} = ?)
     ORDER BY COALESCE(r.status_since, r.opened_at) DESC, r.id DESC LIMIT 1`, [dest, dest]).catch(() => null);
  return r ? Number(r.id) : null;
}

/** This shop, then the other open locations of its account. */
export async function groupShops(companyId: number): Promise<number[]> {
  const rows = await mq<Array<RowDataPacket & { id: number }>>(`
    SELECT c.id FROM companies h JOIN companies c ON c.group_id = h.group_id AND c.id <> h.id AND c.status IN ('trial','active')
     WHERE h.id = ? ORDER BY c.id`, [companyId]);
  return [companyId, ...rows.map(r => Number(r.id))];
}

/**
 * A customer can text one location's number about a car that is at another. When the
 * location they texted has no open file or lead for them and never texted them, the
 * reply goes to the location that has their car, so it is in the car's conversation.
 */
export async function homeForReply(shops: number[], group: number[], dest: string, before: Date | null = null): Promise<number> {
  const at = await shopForReply(shops, dest, before);
  if (!dest || group.length === shops.length || await openFileFor(at, dest) || await lastWasNoFile(at, dest, before) || (await leadForNumber(at, dest))?.open
    || await lastTextedFile(at, dest, before)) return at;
  for (const shop of group) {
    if (shops.includes(shop) || !(await companyFeatures(shop)).includes('sms')) continue;
    if (await openFileFor(shop, dest)) return shop;
  }
  return at;
}

/** The file our last text to this number was about. */
export async function lastTextedFile(companyId: number, dest: string, before: Date | null = null): Promise<number | null> {
  const r = await tqOne<RowDataPacket & { ro_id: number }>(companyId, `
    SELECT m.ro_id FROM sms_messages m JOIN repair_orders r ON r.id = m.ro_id AND r.voided_at IS NULL
     WHERE m.destination = ? AND m.direction = 'out' AND m.state NOT IN ('refused','failed')${before ? ' AND m.created_at <= ?' : ''}
     ORDER BY m.created_at DESC, m.id DESC LIMIT 1`, before ? [dest, before] : [dest]).catch(() => null);
  return r ? Number(r.ro_id) : null;
}

/** Our last text to this customer was about a car with no file yet. */
async function lastWasNoFile(companyId: number, dest: string, before: Date | null = null): Promise<boolean> {
  const r = await tqOne<RowDataPacket & { ro_id: number | null }>(companyId, `
    SELECT ro_id FROM sms_messages WHERE destination = ? AND direction = 'out' AND purpose = 'transactional'
       AND state NOT IN ('refused','failed')${before ? ' AND created_at <= ?' : ''} ORDER BY created_at DESC, id DESC LIMIT 1`,
    before ? [dest, before] : [dest]).catch(() => null);
  return !!r && !r.ro_id;
}

export const openFileFor = (companyId: number, dest: string) => customerFile(companyId, dest, true);

/** The lead for a number: one still being worked first, then the newest. */
export async function leadForNumber(companyId: number, dest: string): Promise<{ id: number; number: string; name: string | null; roId: number | null; open: boolean } | null> {
  if (!dest) return null;
  const l = await tqOne<RowDataPacket>(companyId, `
    SELECT l.id, l.lead_number, l.state, NULLIF(CONCAT_WS(' ', l.first_name, l.last_name), '') AS name,
           IF(r.voided_at IS NULL, r.id, NULL) AS ro_id
      FROM leads l LEFT JOIN repair_orders r ON r.id = l.ro_id
     WHERE l.deleted_at IS NULL AND l.moved_to_company_id IS NULL AND ${TEN('l.phone')} = ?
     ORDER BY l.state IN ('won','lost'), l.id DESC LIMIT 1`, [dest]).catch(() => null);
  return l ? { id: Number(l.id), number: String(l.lead_number), name: l.name ?? null, roId: l.ro_id ? Number(l.ro_id) : null,
    open: l.state !== 'won' && l.state !== 'lost' } : null;
}

/**
 * Which file a reply belongs to: the file our last text to this number was about,
 * so a reply is under the text it answers; failing that, or if that file is closed
 * and there is an open one, the open file whose customer has this number; failing that, the file its lead became, or the customer's last closed
 * file. A lead still being worked comes before a closed file, and is not a file:
 * null then, and null when nothing matches. The reply is kept either way.
 */
export async function fileForNumber(companyId: number, dest: string, before: Date | null = null): Promise<number | null> {
  if (!dest) return null;
  /* Our last text to them was about a lead or an appointment with no file: that is what this answers. */
  if (await lastWasNoFile(companyId, dest, before)) {
    const about = await leadForNumber(companyId, dest);
    return about?.open && !about.roId ? null : openFileFor(companyId, dest);
  }
  const last = await lastTextedFile(companyId, dest, before);
  if (last && await tqOne<RowDataPacket>(companyId, 'SELECT id FROM repair_orders WHERE id = ? AND closed_at IS NULL', [last])) return last;
  const open = await openFileFor(companyId, dest);
  if (open) return open;
  if (last) return last;
  const lead = await leadForNumber(companyId, dest);
  if (lead?.roId) return lead.roId;
  return lead?.open ? null : customerFile(companyId, dest, false);
}

/** People holding any of these roles at this shop. */
export async function holders(companyId: number, roles: string[]): Promise<number[]> {
  if (!roles.length) return [];
  const viaRoles = await mq<Array<RowDataPacket & { user_id: number }>>(`
    SELECT DISTINCT mr.user_id FROM membership_roles mr
      JOIN memberships m ON m.user_id = mr.user_id AND m.company_id = mr.company_id AND m.status = 'active'
     WHERE mr.company_id = ? AND mr.role_key IN (?)`, [companyId, roles]).catch(() => []);
  const viaPrimary = await mq<Array<RowDataPacket & { user_id: number }>>(`
    SELECT user_id FROM memberships WHERE company_id = ? AND status = 'active' AND role IN (?)`,
    [companyId, roles]).catch(() => []);
  return [...new Set([...viaRoles, ...viaPrimary].map(r => Number(r.user_id)))];
}

/** The estimator on the file, or whoever opened it. */
export async function fileOwner(companyId: number, roId: number): Promise<number | null> {
  const est = await tqOne<RowDataPacket & { user_id: number }>(companyId, `
    SELECT user_id FROM ro_assignments WHERE ro_id = ? AND position_key IN ('est', 'estimator')
       AND user_id IS NOT NULL LIMIT 1`, [roId]).catch(() => null);
  if (est) return Number(est.user_id);
  const r = await tqOne<RowDataPacket & { created_by: number | null }>(companyId,
    'SELECT created_by FROM repair_orders WHERE id = ?', [roId]).catch(() => null);
  return r?.created_by ? Number(r.created_by) : null;
}

export async function replyRouting(companyId: number): Promise<Array<{ target: string; enabled: boolean }>> {
  const rows = await tq<Array<RowDataPacket & { target: string; enabled: number }>>(companyId,
    'SELECT target, enabled FROM sms_reply_routing').catch(() => []);
  return rows.map(r => ({ target: r.target, enabled: Number(r.enabled) === 1 }));
}

/** The salespeople on a lead. */
export async function leadPeople(companyId: number, leadId: number | null): Promise<number[]> {
  const l = leadId ? await tqOne<RowDataPacket>(companyId, 'SELECT owner_user_id, sales2_user_id, sales3_user_id FROM leads WHERE id = ?', [leadId]).catch(() => null) : null;
  return l ? [l.owner_user_id, l.sales2_user_id, l.sales3_user_id].filter(Boolean).map(Number) : [];
}

async function notifyReply(companyId: number, roId: number | null, dest: string, body: string): Promise<void> {
  const shown = dest.length === 10 ? `(${dest.slice(0, 3)}) ${dest.slice(3, 6)}-${dest.slice(6)}` : dest;
  if (!roId) {
    const lead = await leadForNumber(companyId, dest);
    const ids = [...new Set([...await holders(companyId, ['front_office']), ...await leadPeople(companyId, lead?.id ?? null)])];
    await notify({ companyId, event: 'sms.reply', leadId: lead?.id ?? null,
      title: lead ? `Text from ${lead.name || shown} — lead ${lead.number}` : `Text from ${shown} — no file`,
      body: body.slice(0, 280), directUserIds: ids, onlyDirect: true,
      dedupeKey: `sms:${dest}:${Date.now()}` });
    return;
  }
  const on = (await replyRouting(companyId)).filter(r => r.enabled).map(r => r.target);
  const ids = new Set(await holders(companyId, on.filter(t => t !== 'file_owner')));
  if (on.includes('file_owner')) { const o = await fileOwner(companyId, roId); if (o) ids.add(o); }
  const ro = await tqOne<RowDataPacket & { ro_number: string; name: string | null }>(companyId, `
    SELECT r.ro_number, c.name FROM repair_orders r LEFT JOIN clients c ON c.id = r.client_id WHERE r.id = ?`, [roId]);
  await notify({ companyId, event: 'sms.reply', roId,
    title: `Text from ${ro?.name || shown} — RO ${ro?.ro_number ?? roId}`,
    body: body.slice(0, 280), directUserIds: [...ids], onlyDirect: true,
    dedupeKey: `sms:${roId}:${Date.now()}` });
}

export async function statusCallback(companyId: number, sid: string, status: string, error?: string): Promise<void> {
  const state = status === 'delivered' ? 'delivered'
    : (status === 'failed' || status === 'undelivered') ? 'failed' : null;
  if (!state || !sid) return;
  const cur = await tqOne<RowDataPacket>(companyId, 'SELECT id FROM sms_messages WHERE twilio_sid = ?', [sid]);
  if (!cur) return;
  await texec(companyId, 'UPDATE sms_messages SET state = ?, reason = COALESCE(?, reason) WHERE id = ?',
    [state, error ? `Twilio error ${error}` : null, cur.id]);
  if (state === 'failed') await sendFailed(companyId, Number(cur.id)).catch(() => undefined);
}
