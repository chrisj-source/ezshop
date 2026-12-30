import { Connection, RowDataPacket } from 'mysql2/promise';
import { adminConnection, mexec, mq } from '../db/master';
import { forgetTenant } from '../db/tenant';
import { pushAppointment } from '../routes/gcal';
import { audit } from './audit';
import { landing, paidPeriodEnds, periodEndForMoment } from './flags';
import { groupOf, shopsInGroup } from './locations';
import { payrollSettings } from './payroll';
import { holdsOwner } from './people-guard';
import { bringFiles, copyRecords, inList, LOCK, money, queueThumbs, rows, Selection, Shop, shop, unknowns } from './shop-import';

/**
 * Send files, leads or a client from one location to another in the same group.
 *
 * The copying is `copyRecords`, the same code that copies a whole shop, given a
 * list of what to take. A copy leaves this shop as it was. A move also locks the
 * record here, in the same transaction: the file is voided with
 * `moved_to_company_id` set, which takes it off the board, the reports and
 * payroll, and its unpaid sales pay goes, so nobody is owed at two shops.
 *
 * Nothing is sent to the customer. Rows are written straight to the tables.
 */

export type Mode = 'move' | 'copy';
export interface Ask { toId: number; mode: Mode; roIds?: number[]; clientId?: number | null; leadId?: number | null }
export interface TransferCheck {
  target: { id: number; name: string }; mode: Mode;
  /** Reasons it will not run. */
  stop: string[];
  notes: string[];
  counts: Array<{ label: string; value: string }>;
}
export class TransferError extends Error { constructor(message: string, public code = 409) { super(message); } }

const n = (v: unknown) => Number(v ?? 0);
const plural = (k: number, one: string, many = one + 's') => `${k} ${k === 1 ? one : many}`;

/** An active owner there, or the Easy Shop administrator, who opens any shop as its owner. */
async function actsAsOwner(userId: number, companyId: number): Promise<boolean> {
  const [r] = await mq<RowDataPacket[]>(`SELECT u.is_platform_owner AS p, m.status FROM users u
    LEFT JOIN memberships m ON m.user_id = u.id AND m.company_id = ? WHERE u.id = ?`, [companyId, userId]);
  if (!r) return false;
  return Number(r.p) === 1 || (r.status === 'active' && await holdsOwner(userId, companyId));
}

/** The other locations in the group: the ones this person owns too, and the names of the rest. */
export async function placesFor(userId: number, fromId: number): Promise<{ places: Array<{ id: number; name: string }>; notOwner: string[] }> {
  const g = await groupOf(fromId);
  if (!g) return { places: [], notOwner: [] };
  const shops = (await shopsInGroup(g.id)).map(s => ({ id: Number(s.id), name: String(s.name) })).filter(s => s.id !== fromId);
  const mine = await Promise.all(shops.map(s => actsAsOwner(userId, s.id)));
  return { places: shops.filter((_, i) => mine[i]), notOwner: shops.filter((_, i) => !mine[i]).map(s => s.name) };
}

/** Work out everything that goes, from what was picked. */
async function select(c: Connection, a: Shop, ask: Ask): Promise<Selection & { clientId: number | null }> {
  const ids = async (sql: string) => [...new Set((await rows(c, sql)).map(r => Number(r.id)).filter(Boolean))];
  let ros = [...new Set((ask.roIds ?? []).map(Number).filter(x => Number.isInteger(x) && x > 0))];
  let leads: number[] = [];
  const clientId = Number(ask.clientId) || null;
  if (ask.leadId) {
    const [l] = await rows(c, `SELECT id, ro_id FROM ${a.db}.leads WHERE id = ? AND deleted_at IS NULL`, [Number(ask.leadId)]);
    if (!l) throw new TransferError('That lead no longer exists.', 404);
    /* A lead that became a file goes with its file. */
    if (l.ro_id) ros = [Number(l.ro_id)]; else leads = [Number(l.id)];
  }
  if (clientId) {
    const [k] = await rows(c, `SELECT id, kind FROM ${a.db}.clients WHERE id = ?`, [clientId]);
    if (!k) throw new TransferError('No such client.', 404);
    if (k.kind === 'insurance') throw new TransferError('Insurance companies are set up at each location. They go across with a file by themselves.', 400);
    const off = await ids(`SELECT id FROM ${a.db}.repair_orders WHERE id IN (${inList(ros)}) AND COALESCE(client_id, 0) <> ${clientId}`);
    if (off.length) throw new TransferError('One of those files belongs to a different client.', 400);
  }
  if (!ros.length && !leads.length && !clientId) throw new TransferError('Pick what to send.', 400);
  const found = await ids(`SELECT id FROM ${a.db}.repair_orders WHERE id IN (${inList(ros)})`);
  if (found.length !== ros.length) throw new TransferError('One of those files no longer exists.', 404);

  const R = inList(ros);
  leads.push(...await ids(`SELECT id FROM ${a.db}.leads WHERE ro_id IN (${R}) AND deleted_at IS NULL`));
  const L = inList(leads);
  const clients = await ids(`SELECT client_id AS id FROM ${a.db}.repair_orders WHERE id IN (${R})
    UNION SELECT insurer_client_id FROM ${a.db}.repair_orders WHERE id IN (${R}) UNION SELECT ${clientId ?? 0}`);
  const users = await ids(`SELECT sales2_user_id AS id FROM ${a.db}.repair_orders WHERE id IN (${R})
    UNION SELECT sales3_user_id FROM ${a.db}.repair_orders WHERE id IN (${R})
    UNION SELECT user_id FROM ${a.db}.ro_assignments WHERE ro_id IN (${R}) UNION SELECT user_id FROM ${a.db}.ro_labour WHERE ro_id IN (${R})
    UNION SELECT user_id FROM ${a.db}.ro_flag_entries WHERE ro_id IN (${R}) UNION SELECT user_id FROM ${a.db}.commission_lines WHERE ro_id IN (${R})
    UNION SELECT source_user_id FROM ${a.db}.commission_lines WHERE ro_id IN (${R})
    UNION SELECT owner_user_id FROM ${a.db}.leads WHERE id IN (${L}) UNION SELECT sales2_user_id FROM ${a.db}.leads WHERE id IN (${L})
    UNION SELECT sales3_user_id FROM ${a.db}.leads WHERE id IN (${L})
    UNION SELECT assigned_user_id FROM ${a.db}.appointments WHERE ro_id IN (${R}) OR lead_id IN (${L})`);
  const contact = await rows(c, `SELECT phone, phone2, email FROM ${a.db}.clients WHERE id IN (${inList(clients)}) AND kind <> 'insurance'
    UNION SELECT phone, NULL, email FROM ${a.db}.leads WHERE id IN (${L})`);
  const phones = new Set<string>(), emails = new Set<string>();
  for (const r of contact) {
    for (const p of [r.phone, r.phone2]) { const d = String(p ?? '').replace(/\D/g, ''); if (d.length >= 10) phones.add(d.slice(-10)); }
    const e = String(r.email ?? '').trim().toLowerCase();
    if (e) emails.add(e);
  }
  return { ros, leads, clients, users, phones: [...phones], emails: [...emails], clientId };
}

/** Why it cannot go, or an empty list. Asked again inside the transaction, with the files locked. */
async function problems(c: Connection, a: Shop, b: Shop, sel: Selection, lock = false): Promise<string[]> {
  const out: string[] = [];
  const list = await rows(c, `SELECT r.id, r.ro_number, r.voided_at, r.moved_to_company_id FROM ${a.db}.repair_orders r WHERE r.id IN (${inList(sel.ros)})${lock ? ' FOR UPDATE' : ''}`);
  for (const r of list) {
    if (r.moved_to_company_id) out.push(`RO ${r.ro_number} was already moved to another location.`);
    else if (r.voided_at) out.push(`RO ${r.ro_number} is voided. Reopen it first.`);
  }
  const map = (t: string) => `JOIN ${b.db}.shop_import_map m ON m.source_company_id = ${a.id} AND m.table_name = '${t}' AND m.old_id = s.id`;
  for (const r of await rows(c, `SELECT s.ro_number, t.ro_number AS there FROM ${a.db}.repair_orders s ${map('repair_orders')}
      LEFT JOIN ${b.db}.repair_orders t ON t.id = m.new_id WHERE s.id IN (${inList(sel.ros)})`)) {
    out.push(`RO ${r.ro_number} was already sent to ${b.name}${r.there ? ` and is RO ${r.there} there` : ''}.`);
  }
  if (!sel.ros.length) for (const r of await rows(c, `SELECT s.lead_number FROM ${a.db}.leads s ${map('leads')} WHERE s.id IN (${inList(sel.leads)})`)) {
    out.push(`Lead ${r.lead_number} was already sent to ${b.name}.`);
  }
  return out;
}

async function open(fromId: number, userId: number, ask: Ask): Promise<{ a: Shop; b: Shop }> {
  if (ask.mode !== 'move' && ask.mode !== 'copy') throw new TransferError('Pick move or copy.', 400);
  if (!await actsAsOwner(userId, fromId)) throw new TransferError('Only an owner can send records to another location.', 403);
  if (!(await placesFor(userId, fromId)).places.some(p => p.id === Number(ask.toId))) {
    throw new TransferError('Pick a location in your company that you are also an owner of.', 403);
  }
  return { a: await shop(fromId), b: await shop(Number(ask.toId)) };
}

async function shopsReady(c: Connection, a: Shop, b: Shop): Promise<string[]> {
  if (a.host !== b.host) return ['The two locations are on different database servers.'];
  if (a.version !== b.version) return ['The two locations are on different database versions. Run npm run migrate on the server first.'];
  const odd = await unknowns(c, a, b);
  return odd.length ? [`The two databases do not line up: ${odd.slice(0, 6).join(', ')}. Run npm run schema-audit on the server.`] : [];
}

/** What would happen. Reads only. */
export async function checkTransfer(fromId: number, userId: number, ask: Ask): Promise<TransferCheck> {
  const { a, b } = await open(fromId, userId, ask);
  const c = await adminConnection();
  try {
    const out: TransferCheck = { target: { id: b.id, name: b.name }, mode: ask.mode, stop: await shopsReady(c, a, b), notes: [], counts: [] };
    if (out.stop.length) return out;
    const sel = await select(c, a, ask);
    out.stop = await problems(c, a, b, sel);
    const R = inList(sel.ros), L = inList(sel.leads), move = ask.mode === 'move';
    const one = async (sql: string) => (await rows(c, sql))[0];
    const count = async (t: string, where: string) => n((await one(`SELECT COUNT(*) AS k FROM ${a.db}.${t} WHERE ${where}`)).k);
    const add = (label: string, value: number | string) => { if (value) out.counts.push({ label, value: String(value) }); };

    const who = await rows(c, sel.clients.length
      ? `SELECT name FROM ${a.db}.clients WHERE id IN (${inList(sel.clients)}) AND kind <> 'insurance'`
      : `SELECT TRIM(CONCAT_WS(' ', first_name, last_name)) AS name FROM ${a.db}.leads WHERE id IN (${L})`);
    const f = await one(`SELECT COUNT(*) AS k, COALESCE(SUM(closed_at IS NULL AND close_date IS NULL), 0) AS open, COALESCE(SUM(close_date IS NOT NULL), 0) AS closed,
      COALESCE(SUM(amount_cents), 0) AS amount FROM ${a.db}.repair_orders WHERE id IN (${R})`);
    add('Customer', who.map(r => r.name).join(', '));
    add('Files', (await rows(c, `SELECT ro_number FROM ${a.db}.repair_orders WHERE id IN (${R}) ORDER BY id`)).map(r => `RO ${r.ro_number}`).join(', '));
    if (n(f.amount)) add('Total', money(f.amount));
    const paid = n((await one(`SELECT COALESCE(SUM(amount_cents), 0) AS k FROM ${a.db}.ro_payments WHERE voided_at IS NULL AND ro_id IN (${R})`)).k);
    if (paid) add('Payments collected', money(paid));
    add('Photos and documents', await count('documents', `deleted_at IS NULL AND ro_id IN (${R})`) + await count('lead_documents', `lead_id IN (${L})`));
    add('Parts lines', await count('parts_lines', `ro_id IN (${R})`));
    add('Notes', await count('ro_notes', `ro_id IN (${R})`) + await count('lead_events', `lead_id IN (${L}) AND kind <> 'auto'`));
    add('Leads', sel.leads.length);
    const appts = await count('appointments', `cancelled_at IS NULL AND starts_at >= NOW() AND (ro_id IN (${R}) OR lead_id IN (${L}))`);
    add('Appointments ahead', appts);

    const taken = await rows(c, `SELECT s.ro_number FROM ${a.db}.repair_orders s JOIN ${b.db}.repair_orders t ON t.ro_number = s.ro_number WHERE s.id IN (${R})`);
    if (taken.length) out.notes.push(`${taken.map(r => 'RO ' + r.ro_number).join(', ')} ${taken.length === 1 ? 'is a number' : 'are numbers'} already used at ${b.name}, so it gets -2 on the end there.`);
    const hidden = await rows(c, `SELECT DISTINCT t.label FROM ${a.db}.repair_orders s JOIN ${b.db}.statuses t ON t.slot_id = s.status_slot
      WHERE s.closed_at IS NULL AND t.visible = 0 AND s.id IN (${R})`);
    if (hidden.length) out.notes.push(`${hidden.map(r => r.label).join(', ')} is a hidden status at ${b.name}. Change the status there after it arrives.`);
    const owed = n((await one(`SELECT COALESCE(SUM(amount_cents), 0) AS k FROM ${a.db}.commission_lines WHERE paid_at IS NULL AND ro_id IN (${R})`)).k);
    if (owed) out.notes.push(move ? `${money(owed)} of sales pay not paid yet moves too. ${b.name} pays it.`
      : `${money(owed)} of sales pay not paid yet will show as owed at both locations. Pay it at one of them only.`);
    const flags = (await flagLandings(c, a, b, sel.ros)).filter(x => !x.paid).reduce((s, x) => s + x.cents, 0);
    if (flags) out.notes.push(move ? `${money(flags)} of flagged work not paid yet moves too. ${b.name} pays it in its next open payroll week.`
      : `${money(flags)} of flagged work not paid yet will be on payroll at both locations. Pay it at one of them only.`);
    const lost = await rows(c, `SELECT DISTINCT st.display_name AS name FROM ${a.db}.commission_lines l LEFT JOIN ${a.db}.staff st ON st.user_id = l.user_id
      WHERE l.kind = 'override' AND l.paid_at IS NULL AND l.ro_id IN (${R}) AND NOT EXISTS (SELECT 1 FROM ${b.db}.sales_overrides o WHERE o.user_id = l.user_id)`);
    if (lost.length) out.notes.push(`${lost.map(r => r.name ?? 'Somebody').join(', ')} has an override on this job and no override set up at ${b.name}. Set it up on Sales pay there, or it comes off when the job next changes.`);
    const here = (await mq<RowDataPacket[]>("SELECT user_id FROM memberships WHERE company_id = ? AND status = 'active'", [b.id])).map(r => Number(r.user_id));
    const away = sel.users.filter(u => !here.includes(u));
    if (away.length) {
      const names = (await rows(c, `SELECT display_name AS name FROM ${a.db}.staff WHERE user_id IN (${inList(away)}) ORDER BY display_name`)).map(r => r.name);
      if (names.length) out.notes.push(`${names.join(', ')} ${names.length === 1 ? 'does' : 'do'} not work at ${b.name}. Their name, work and pay on the job go across. They cannot sign in there unless you add them.`);
    }
    if (move && n(f.closed)) out.notes.push(`${plural(n(f.closed), 'closed file')} will come out of the reports at ${a.name} and count at ${b.name}. Payroll already paid at ${a.name} does not change.`);
    if (!move && n(f.k)) out.notes.push('The files will be at both locations and count in the reports at both.' +
      (n(f.open) ? ` Work the open ones at ${b.name} only. A status change can text the customer, so changing it at both can text them twice.` : ''));
    if (move && sel.clientId) {
      const stay = await count('repair_orders', `client_id = ${sel.clientId} AND voided_at IS NULL AND id NOT IN (${R})`);
      if (stay) out.notes.push(`${plural(stay, 'file')} for this client ${stay === 1 ? 'stays' : 'stay'} at ${a.name}, so the client stays on its list too.`);
    }
    return out;
  } finally { await c.end(); }
}

/**
 * Each flagged entry: paid at the source already, or the moment it counts at the
 * target. A paid one is marked so the target never pays it again. An unpaid one
 * whose week is already paid at the target rolls to the next open week there.
 */
async function flagLandings(c: Connection, a: Shop, b: Shop, ros: number[]): Promise<Array<{ id: number; paid: boolean; at: string; cents: number }>> {
  const list = await rows(c, `SELECT id, DATE_FORMAT(counts_at, '%Y-%m-%d %H:%i:%s') AS at, cost_cents, paid_elsewhere FROM ${a.db}.ro_flag_entries WHERE ro_id IN (${inList(ros)})`);
  if (!list.length) return [];
  const { closeDay, cutoff } = await payrollSettings(a.id);
  const paidWeeks = new Set(await paidPeriodEnds(a.id));
  const out = [];
  for (const r of list) {
    const paid = !!Number(r.paid_elsewhere) || paidWeeks.has(periodEndForMoment(String(r.at), closeDay, cutoff));
    out.push({ id: Number(r.id), paid, cents: n(r.cost_cents), at: paid ? String(r.at) : (await landing(b.id, String(r.at), false)).countsAt });
  }
  return out;
}

/** Do it. Everything goes, or nothing changes. */
export async function runTransfer(fromId: number, actor: { id: number; name: string }, ask: Ask): Promise<{
  target: { id: number; name: string }; files: Array<{ from: string; to: string }>; leads: number; missing: number;
}> {
  const { a, b } = await open(fromId, actor.id, ask);
  const move = ask.mode === 'move';
  const c = await adminConnection();
  let id = 0;
  try {
    const [got] = await rows(c, 'SELECT GET_LOCK(?, 20) AS ok', [LOCK]);
    if (Number(got.ok) !== 1) throw new TransferError('Another copy between locations is running. Try again in a minute.');
    const ready = await shopsReady(c, a, b);
    if (ready.length) throw new TransferError(ready.join(' '));
    const sel = await select(c, a, ask);
    const stop = await problems(c, a, b, sel);
    if (stop.length) throw new TransferError(stop.join(' '));
    const R = inList(sel.ros), L = inList(sel.leads);
    id = (await mexec('INSERT INTO shop_imports (source_company_id, target_company_id, kind, started_by) VALUES (?, ?, ?, ?)', [a.id, b.id, ask.mode, actor.id])).insertId;

    await bringFiles(c, a, b, sel);
    const map = `${b.db}.shop_import_map`;
    const ahead = move ? (await rows(c, `SELECT id FROM ${a.db}.appointments WHERE cancelled_at IS NULL AND starts_at >= NOW() AND (ro_id IN (${R}) OR lead_id IN (${L}))`)).map(r => Number(r.id)) : [];

    await copyRecords(c, id, a, b, false, sel, async () => {
      /* The files are locked from here, and nothing can be added to them. */
      const now = await problems(c, a, b, sel, true);
      if (now.length) throw new TransferError(now.join(' '));
      /* A customer or vendor sent before and since deleted there is sent again. */
      for (const t of ['clients', 'vehicles', 'vendors', 'referrers']) {
        await c.query(`DELETE FROM ${map} WHERE source_company_id = ? AND table_name = ? AND new_id NOT IN (SELECT id FROM ${b.db}.${t})`, [a.id, t]);
      }
    }, async () => {
      await settle(c, a, b, id, sel, actor, move);
      if (move) await lockSource(c, a, b, id, sel, actor);
    });

    /* The records are in. A failure past here must not read as a failed move. */
    let missing = 0;
    try { missing = (await bringFiles(c, a, b, sel)).missing; await queueThumbs(c, b, id); } catch { missing = -1; }
    const files = (await rows(c, `SELECT m.old_id, m.new_id, t.ro_number AS there, COALESCE(v.ro_number, s.ro_number) AS was FROM ${map} m
      JOIN ${b.db}.repair_orders t ON t.id = m.new_id JOIN ${a.db}.repair_orders s ON s.id = m.old_id
      LEFT JOIN ${a.db}.ro_voids v ON v.id = (SELECT MAX(x.id) FROM ${a.db}.ro_voids x WHERE x.ro_id = s.id AND s.moved_to_company_id IS NOT NULL)
      WHERE m.import_id = ? AND m.table_name = 'repair_orders' ORDER BY m.old_id`, [id]));
    await mexec("UPDATE shop_imports SET state = 'done', result = ?, finished_at = NOW() WHERE id = ?",
      [JSON.stringify({ files: files.map(f => f.was), leads: sel.leads.length, clientId: sel.clientId }), id]).catch(() => undefined);
    forgetTenant(b.id);
    if (move) forgetTenant(a.id);

    /* Google calendars: off this location's, on to the other's. */
    for (const x of ahead) await pushAppointment(a.id, x, 'cancel').catch(() => undefined);
    for (const r of await rows(c, `SELECT t.id FROM ${b.db}.appointments t JOIN ${map} m ON m.table_name = 'appointments' AND m.new_id = t.id AND m.import_id = ?
      WHERE t.cancelled_at IS NULL AND t.starts_at >= NOW()`, [id])) await pushAppointment(b.id, Number(r.id), 'save').catch(() => undefined);

    const did = move ? 'moved' : 'copied';
    const log = (cid: number, entity: string, entityId: number, roId: number | null, label: string) =>
      audit(cid, { user: actor, source: 'group' }, { entity, entityId, roId, action: `record_${did}`, area: entity === 'lead' ? 'Lead' : 'Repair order', sensitive: true,
        label: label.slice(0, 190), detail: { importId: id, fromId: a.id, toId: b.id } }).catch(() => undefined);
    for (const f of files) {
      await log(a.id, 'repair_order', Number(f.old_id), Number(f.old_id), `RO ${f.was} ${did} to ${b.name}`);
      await log(b.id, 'repair_order', Number(f.new_id), Number(f.new_id), `RO ${f.there} ${did} from ${a.name}`);
    }
    if (!files.length) for (const r of await rows(c, `SELECT old_id, new_id, table_name FROM ${map} WHERE import_id = ? AND table_name = ?`, [id, sel.leads.length ? 'leads' : 'clients'])) {
      const e = r.table_name === 'leads' ? 'lead' : 'client', name = e === 'lead' ? 'Lead' : 'Client';
      await log(a.id, e, Number(r.old_id), null, `${name} ${did} to ${b.name}`);
      await log(b.id, e, Number(r.new_id), null, `${name} ${did} from ${a.name}`);
    }
    return { target: { id: b.id, name: b.name }, files: files.map(f => ({ from: String(f.was), to: String(f.there) })), leads: sel.leads.length, missing };
  } catch (e) {
    if (id) await mexec("UPDATE shop_imports SET state = 'failed', error = ?, finished_at = NOW() WHERE id = ? AND state = 'running'",
      [String((e as Error).message).slice(0, 500), id]).catch(() => undefined);
    throw e;
  } finally { await c.end().catch(() => undefined); }
}

/** What the copied rows need at the target before they are real. */
async function settle(c: Connection, a: Shop, b: Shop, id: number, sel: Selection, actor: { id: number; name: string }, move: boolean): Promise<void> {
  const mapped = (t: string) => `JOIN ${b.db}.shop_import_map m ON m.source_company_id = ${a.id} AND m.table_name = '${t}' AND m.import_id = ${id}`;
  const [k] = await rows(c, `SELECT COUNT(*) AS n FROM ${b.db}.shop_import_map WHERE import_id = ? AND table_name = 'repair_orders' AND is_new = 1`, [id]);
  if (n(k.n) !== sel.ros.length) throw new TransferError('Not every file came across. Nothing was changed. Try again.');

  for (const f of await flagLandings(c, a, b, sel.ros)) {
    await c.query(`UPDATE ${b.db}.ro_flag_entries t ${mapped('ro_flag_entries')} AND m.new_id = t.id AND m.old_id = ? SET t.paid_elsewhere = ?, t.counts_at = ?`, [f.id, f.paid ? 1 : 0, f.at]);
  }
  /* Coming back to a shop that still has the texts from the first time: they go on the new file. */
  await c.query(`UPDATE ${b.db}.sms_messages t ${mapped('sms_messages')} AND m.new_id = t.id AND m.is_new = 0
    JOIN ${a.db}.sms_messages s ON s.id = m.old_id JOIN ${b.db}.shop_import_map r ON r.source_company_id = ${a.id} AND r.table_name = 'repair_orders' AND r.old_id = s.ro_id
    SET t.ro_id = r.new_id`);
  if (move) await c.query(`UPDATE ${b.db}.appointments t ${mapped('appointments')} AND m.new_id = t.id JOIN ${a.db}.appointments s ON s.id = m.old_id SET t.remind_1d = s.remind_1d`);
  /* A customer switched off here, by an earlier move or by hand, is wanted again. */
  await c.query(`UPDATE ${b.db}.clients t ${mapped('clients')} AND m.new_id = t.id SET t.active = 1`);
  /* The customer already had this record at the target when they were sent earlier. */
  if (sel.clients.length) await c.query(`UPDATE ${b.db}.clients t JOIN ${b.db}.shop_import_map m ON m.source_company_id = ${a.id} AND m.table_name = 'clients' AND m.new_id = t.id
    SET t.active = 1 WHERE m.old_id IN (${inList(sel.clients)})`);
  const did = `${move ? 'Moved' : 'Copied'} here from ${a.name}.`;
  await c.query(`INSERT INTO ${b.db}.ro_notes (ro_id, kind, body, user_id, user_name) SELECT new_id, 'auto', ?, ?, ? FROM ${b.db}.shop_import_map WHERE import_id = ? AND table_name = 'repair_orders'`, [did, actor.id, actor.name, id]);
  await c.query(`INSERT INTO ${b.db}.lead_events (lead_id, kind, body, user_id, user_name) SELECT new_id, 'auto', ?, ?, ? FROM ${b.db}.shop_import_map WHERE import_id = ? AND table_name = 'leads' AND is_new = 1`, [did, actor.id, actor.name, id]);
}

/** A move: what is left at the shop it came from is a locked record. */
async function lockSource(c: Connection, a: Shop, b: Shop, id: number, sel: Selection & { clientId?: number | null }, actor: { id: number; name: string }): Promise<void> {
  const R = inList(sel.ros), L = inList(sel.leads), db = a.db;
  const why = `Moved to ${b.name}`.slice(0, 48);
  /* Paid lines stay: they are this shop's record of money it paid out. */
  await c.query(`DELETE FROM ${db}.commission_lines WHERE paid_at IS NULL AND ro_id IN (${R})`);
  await c.query(`DELETE FROM ${db}.commission_reviews WHERE decided_at IS NULL AND ro_id IN (${R})`);
  await c.query(`UPDATE ${db}.parts_lines SET return_cleared_at = NOW() WHERE return_flagged_at IS NOT NULL AND return_cleared_at IS NULL AND ro_id IN (${R})`);
  await c.query(`UPDATE ${db}.ro_mentions SET cleared_at = NOW() WHERE cleared_at IS NULL AND ro_id IN (${R})`);
  await c.query(`UPDATE ${db}.appointments SET cancelled_at = NOW(), cancel_told = 1 WHERE cancelled_at IS NULL AND starts_at >= NOW() AND (ro_id IN (${R}) OR lead_id IN (${L}))`);
  /* A held website booking is answered from the other shop now. */
  await c.query(`UPDATE ${db}.funnel_requests SET state = 'lapsed', answered_at = NOW(), answered_by = ?, answered_name = ? WHERE state = 'held' AND (ro_id IN (${R}) OR lead_id IN (${L}))`, [actor.id, actor.name]);

  await c.query(`INSERT INTO ${db}.ro_voids (ro_id, ro_number, reason, status_slot, amount_cents, voided_by, voided_by_name)
    SELECT id, ro_number, ?, status_slot, COALESCE(amount_cents, 0), ?, ? FROM ${db}.repair_orders WHERE id IN (${R})`, [why, actor.id, actor.name]);
  await c.query(`INSERT INTO ${db}.ro_notes (ro_id, kind, body, user_id, user_name)
    SELECT s.id, 'auto', CONCAT('Moved to ', ?, ' as RO ', t.ro_number, '. This record is locked.'), ?, ? FROM ${db}.repair_orders s
      JOIN ${b.db}.shop_import_map m ON m.source_company_id = ${a.id} AND m.table_name = 'repair_orders' AND m.old_id = s.id AND m.import_id = ${id}
      JOIN ${b.db}.repair_orders t ON t.id = m.new_id`, [b.name, actor.id, actor.name]);
  /* The number is freed, so the file can come back under it. */
  await c.query(`UPDATE ${db}.repair_orders SET voided_at = NOW(), moved_to_company_id = ?, on_hold = 0, hold_reason = NULL, hold_owner = NULL, hold_since = NULL,
      ro_number = CONCAT(LEFT(ro_number, 14), '-MOVED-', id) WHERE id IN (${R})`, [b.id]);
  await c.query(`UPDATE ${db}.leads SET deleted_at = NOW(), deleted_by = ?, delete_reason = ?, moved_to_company_id = ?, lead_number = CONCAT(LEFT(lead_number, 10), '-M', id) WHERE id IN (${L})`, [actor.id, why, b.id]);
  await c.query(`INSERT INTO ${db}.lead_events (lead_id, kind, body, user_id, user_name) SELECT id, 'auto', ?, ?, ? FROM ${db}.leads WHERE id IN (${L})`, [`${why}.`, actor.id, actor.name]);
  /* The customer comes off this shop's list once nothing of theirs is left here. An account is only taken off when it was picked. */
  await c.query(`UPDATE ${db}.clients k SET k.active = 0 WHERE k.id IN (${inList(sel.clients)}) AND k.kind <> 'insurance' AND (k.kind = 'retail' OR k.id = ?)
    AND NOT EXISTS (SELECT 1 FROM ${db}.repair_orders r WHERE r.client_id = k.id AND r.voided_at IS NULL)`, [sel.clientId ?? 0]);
}
