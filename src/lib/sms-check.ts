import { RowDataPacket } from 'mysql2/promise';
import { texec, tq, tqOne } from '../db/tenant';
import { normalise } from './consent';
import { account, Account, API, fileForNumber, sharingNumber, shopForReply, smsSummary, START_WORDS, STOP_WORDS, twilio } from './sms';
import { release, suppress, suppressionState } from './suppression';

/**
 * Do customers' replies reach us, and what did we miss?
 *
 * Twilio sends a reply to one address: the Messaging Service's, or, when the
 * service leaves it to the number (or there is no service), the number's own.
 * Empty or wrong, and the customer's text arrives at Twilio and stops there.
 */

export type Verdict = 'ok' | 'empty' | 'other' | 'app' | 'get';
export interface Spot { kind: 'number' | 'service'; sid: string; label: string; url: string | null; verdict: Verdict }
export interface SetupCheck { ok: boolean; want: string; spots: Spot[]; numbers: string[]; problem: string | null }

const MSG = 'https://messaging.twilio.com/v1';
type Row = Record<string, unknown>;
const same = (a: unknown, b: string) => String(a ?? '').trim().replace(/\/$/, '').toLowerCase() === b.toLowerCase();

function verdict(url: unknown, method: unknown, want: string): Verdict {
  if (!String(url ?? '').trim()) return 'empty';
  if (!same(url, want)) return 'other';
  return String(method ?? 'POST').toUpperCase() === 'GET' ? 'get' : 'ok';
}

async function needAccount(companyId: number): Promise<Account> {
  const a = await account(companyId);
  if (!a) throw new Error('No Twilio account is saved for this shop.');
  if (!a.sender) throw new Error('Choose what this shop sends from first.');
  return a;
}

const numbersUrl = (a: Account, phone: string) => `${API}/Accounts/${a.account_sid}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(phone)}`;

async function spotFor(a: Account, phone: string, want: string): Promise<Spot | null> {
  const r = await twilio(a, 'GET', numbersUrl(a, phone));
  const n = ((r.incoming_phone_numbers ?? []) as Row[]).find(x => String(x.phone_number) === phone);
  if (!n) return null;
  return { kind: 'number', sid: String(n.sid), label: phone, url: n.sms_url ? String(n.sms_url) : null,
    /* An application on the number overrides its address. */
    verdict: n.sms_application_sid ? 'app' : verdict(n.sms_url, n.sms_method, want) };
}

/** The numbers in a Messaging Service, every page. */
async function serviceNumbers(a: Account, sid: string): Promise<string[]> {
  const out: string[] = [];
  let url: string | null = `${MSG}/Services/${sid}/PhoneNumbers?PageSize=100`;
  for (let i = 0; url && i < 10; i++) {
    const r: Row = await twilio(a, 'GET', url);
    out.push(...((r.phone_numbers ?? []) as Row[]).map(x => String(x.phone_number)));
    const next = (r.meta as Row | undefined)?.next_page_url;
    /* The token goes out with every request, so only ever to Twilio. */
    url = typeof next === 'string' && next.startsWith(MSG + '/') ? next : null;
  }
  return out;
}

/** A number can sit in a service even when the shop sends from the number itself. */
async function serviceHolding(a: Account, phone: string): Promise<Row | null> {
  const r = await twilio(a, 'GET', `${MSG}/Services?PageSize=50`);
  for (const s of (r.services ?? []) as Row[]) if ((await serviceNumbers(a, String(s.sid))).includes(phone)) return s;
  return null;
}

export async function checkInbound(companyId: number): Promise<SetupCheck> {
  const a = await needAccount(companyId), want = (await smsSummary(companyId)).inboundUrl;
  const service = a.sender_kind === 'service' ? await twilio(a, 'GET', `${MSG}/Services/${a.sender}`) : await serviceHolding(a, a.sender!);
  const numbers = service ? await serviceNumbers(a, String(service.sid)) : [a.sender!];
  const spots: Spot[] = [];
  let problem: string | null = null;
  if (service && !service.use_inbound_webhook_on_number) {
    spots.push({ kind: 'service', sid: String(service.sid), label: String(service.friendly_name ?? service.sid),
      url: service.inbound_request_url ? String(service.inbound_request_url) : null, verdict: verdict(service.inbound_request_url, service.inbound_method, want) });
  } else {
    if (!numbers.length) problem = 'This Messaging Service has no phone number in it.';
    for (const n of numbers) {
      const s = await spotFor(a, n, want);
      if (s) spots.push(s); else problem = `${n} is not a phone number on this Twilio account.`;
    }
  }
  return { ok: !problem && spots.length > 0 && spots.every(s => s.verdict === 'ok'), want, spots, numbers, problem };
}

/**
 * Put our address in at Twilio. Only on the places the check just looked at,
 * and only where the person saw what is there now: `seen` is the address they
 * were shown, and a different one means somebody changed it since.
 */
export async function setInbound(companyId: number, sid: string, seen: string | null): Promise<{ check: SetupCheck; was: string | null }> {
  const a = await needAccount(companyId), now = await checkInbound(companyId);
  const s = now.spots.find(x => x.sid === sid);
  if (!s) throw new Error('That is not where this shop\'s replies go. Check again.');
  if ((s.url ?? '') !== (seen ?? '')) throw new Error('The address at Twilio changed since you checked. Check again.');
  if (s.verdict === 'app') throw new Error('This number is run by a Twilio application. Change it in the Twilio console.');
  if (s.verdict !== 'ok') {
    if (s.kind === 'service') await twilio(a, 'POST', `${MSG}/Services/${s.sid}`, { InboundRequestUrl: now.want, InboundMethod: 'POST' });
    else await twilio(a, 'POST', `${API}/Accounts/${a.account_sid}/IncomingPhoneNumbers/${s.sid}.json`, { SmsUrl: now.want, SmsMethod: 'POST' });
  }
  return { check: await checkInbound(companyId), was: s.url };
}

/* --------------------------------------------------------------- replies */

/** As far back as the Texts button shows. */
export const DAYS_BACK = 60;
interface In { sid: string; from: string; body: string; at: Date }

async function receivedAt(a: Account, numbers: string[]): Promise<{ list: In[]; cut: boolean }> {
  const since = new Date(Date.now() - DAYS_BACK * 86400_000), out = new Map<string, In>();
  let cut = false;
  for (const n of numbers) {
    let url: string | null = `${API}/Accounts/${a.account_sid}/Messages.json?To=${encodeURIComponent(n)}&DateSent%3E=${since.toISOString().slice(0, 10)}&PageSize=1000`;
    for (let i = 0; url; i++) {
      if (i >= 20) { cut = true; break; }
      const r: Row = await twilio(a, 'GET', url);
      for (const m of (r.messages ?? []) as Row[]) {
        const at = new Date(String(m.date_sent ?? m.date_created));
        if (m.direction !== 'inbound' || !m.sid || Number.isNaN(at.getTime()) || at < since) continue;
        out.set(String(m.sid), { sid: String(m.sid), from: String(m.from ?? ''), body: String(m.body ?? ''), at });
      }
      const next = r.next_page_uri;
      url = typeof next === 'string' && next.startsWith('/2010-04-01/Accounts/') ? 'https://api.twilio.com' + next : null;
    }
  }
  return { list: [...out.values()].sort((x, y) => x.at.getTime() - y.at.getTime()), cut };
}

export interface Missed { received: number; missed: number; stops: number; starts: number; brought: number; from: string | null; cut: boolean }

/**
 * Replies Twilio has and we do not. With `bring`, they are put in as unread
 * texts at the time the customer sent them. Nobody is notified one by one: they
 * show under Texts. The last STOP or START from each number is then obeyed.
 */
export async function missedReplies(companyId: number, bring: boolean): Promise<Missed> {
  const a = await needAccount(companyId);
  const numbers = a.sender_kind === 'service' ? await serviceNumbers(a, a.sender!) : [a.sender!];
  const { list, cut } = await receivedAt(a, numbers);
  /* A reply may have been filed at another location that sends from the same number. */
  const have = new Set<string>(), shops = await sharingNumber(companyId);
  for (let i = 0; i < list.length; i += 500) {
    for (const s of shops) for (const r of await tq<RowDataPacket[]>(s, 'SELECT twilio_sid FROM sms_messages WHERE twilio_sid IN (?)', [list.slice(i, i + 500).map(m => m.sid)])) have.add(String(r.twilio_sid));
  }
  const missed = list.filter(m => !have.has(m.sid));

  /* What each number said last, out of everything Twilio holds. A STOP that a
     later START took back is not acted on, and the other way round. */
  const last = new Map<string, { word: 'stop' | 'start'; m: In }>();
  for (const m of list) {
    const w = m.body.trim().toLowerCase().replace(/[^a-z]/g, ''), dest = normalise('sms', m.from);
    if (dest && (STOP_WORDS.has(w) || START_WORDS.has(w))) last.set(dest, { word: STOP_WORDS.has(w) ? 'stop' : 'start', m });
  }
  const acts = [...last].filter(([, v]) => !have.has(v.m.sid));
  const out: Missed = { received: list.length, missed: missed.length, stops: acts.filter(([, v]) => v.word === 'stop').length,
    starts: acts.filter(([, v]) => v.word === 'start').length, brought: 0, from: missed[0]?.at.toISOString() ?? null, cut };
  if (!bring) return out;

  /* Stored times are the database's own clock, read back as UTC. Twilio's are put on the same one. */
  const clock = await tqOne<RowDataPacket>(companyId, 'SELECT NOW() AS n');
  const skew = Math.round((new Date(clock!.n).getTime() - Date.now()) / 60_000) * 60_000;
  const stored = (d: Date) => new Date(d.getTime() + skew);

  /* STOP first: whatever else fails, nobody who said stop is texted again. */
  for (const [dest, v] of acts) for (const shop of shops) {
    const now = await suppressionState('sms', dest, shop);
    if (v.word === 'stop') { if (!now.suppressed) await suppress(shop, 'sms', dest, { reason: 'stop', source: 'reply', note: 'Found at Twilio later' }); }
    else if (now.where === 'shop' && now.reason === 'stop' && now.since && now.since < stored(v.m.at)) await release(shop, 'sms', dest, null);
  }
  for (const m of missed) {
    const dest = normalise('sms', m.from);
    const shop = await shopForReply(shops, dest, stored(m.at));
    /* The file our last text before this one was about, else the open file for the number. */
    const prior = await tqOne<RowDataPacket>(shop, `SELECT ro_id FROM sms_messages WHERE destination = ? AND direction = 'out' AND ro_id IS NOT NULL AND created_at <= ?
      ORDER BY created_at DESC LIMIT 1`, [dest, stored(m.at)]);
    const roId = prior ? Number(prior.ro_id) : await fileForNumber(shop, dest);
    const r = await texec(shop, `INSERT IGNORE INTO sms_messages (direction, ro_id, destination, body, purpose, state, twilio_sid, created_at)
      VALUES ('in', ?, ?, ?, 'reply', 'received', ?, ?)`, [roId, dest, m.body.slice(0, 1600), m.sid, stored(m.at)]);
    out.brought += r.affectedRows ? 1 : 0;
  }
  return out;
}
