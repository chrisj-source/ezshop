import { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { texec, tqOne, withTenantTx } from '../db/tenant';
import { refuseEmail } from './suppression';
import { nameOnFile, renameEverywhere } from './leadname';
import { answersToFile, emailOk, STATES, vinOk, WorkOrder } from './workorder';
import { reconcile } from './pay';

/**
 * A lead's information, corrected after the lead is made.
 *
 * The contact details are columns on the lead. The VIN, claim and insurance are
 * in `work_order_drafts`, because that is what the work order and the rental
 * agreement start from, so a claim number typed here is never typed again.
 * Once the lead has a file, the vehicle and the claim are the file's.
 */

const INFO = ['vin', 'year', 'make', 'model', 'color', 'plate', 'miles', 'insurer', 'policy', 'claim', 'lossDate', 'deductible'] as const;
const CONTACT = ['firstName', 'lastName', 'phone', 'email', 'street', 'city', 'state', 'zip'];
const COLUMN: Record<string, string> = { firstName: 'first_name', lastName: 'last_name', phone: 'phone', email: 'email', street: 'address', city: 'city', state: 'addr_state',
  zip: 'zip', source: 'source', payer: 'payer', vehicle: 'vehicle_text', note: 'damage_note' };
const MAX: Record<string, number> = { firstName: 80, lastName: 80, phone: 32, email: 190, street: 190, city: 90, state: 2, zip: 10, source: 48, payer: 12, vehicle: 160, note: 2000,
  vin: 24, year: 4, make: 64, model: 96, color: 64, plate: 16, miles: 12, insurer: 190, policy: 64, claim: 64, lossDate: 10, deductible: 20 };
const LABEL: Record<string, string> = { firstName: 'First name', lastName: 'Last name', phone: 'Phone', email: 'Email', street: 'Address', city: 'City', state: 'State', zip: 'ZIP',
  source: 'Source', payer: 'Who pays', vehicle: 'Vehicle', note: 'Damage note', vin: 'VIN', color: 'Color', plate: 'Plate', miles: 'Mileage',
  insurer: 'Insurance company', policy: 'Policy number', claim: 'Claim number', lossDate: 'Date of loss', deductible: 'Deductible', dropTbd: 'Drop-off date' };

const ten = (v: unknown) => String(v ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
const dollars = (c: unknown) => c === null || c === undefined ? '' : (Number(c) / 100).toFixed(2);

/** A signed order with its money as the form types it. What was promised is asked again each time. */
function typed(d: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...d, deductible: dollars(d.deductible), due: dollars(d.due), rentalDay: dollars(d.rentalDay), rentalMax: dollars(d.rentalMax) })) {
    if (['promised', 'promises', 'byHand', 'dateIn'].includes(k)) continue;
    if (v !== null && v !== undefined && String(v)) out[k] = String(v);
  }
  return out;
}

/** What is known beyond the lead's own columns: filled in and not signed, or the last one signed. */
async function kept(cid: number, leadId: number): Promise<Record<string, string>> {
  const d = await tqOne<RowDataPacket>(cid, 'SELECT data FROM work_order_drafts WHERE lead_id = ? AND data IS NOT NULL', [leadId]);
  if (d) return JSON.parse(String(d.data)) as Record<string, string>;
  const s = await tqOne<RowDataPacket>(cid, 'SELECT data FROM work_orders WHERE lead_id = ? ORDER BY id DESC LIMIT 1', [leadId]);
  return s ? typed(JSON.parse(String(s.data)) as Record<string, unknown>) : {};
}

/** The extra details a lead screen shows and its edit form starts with. */
export async function leadInfo(cid: number, leadId: number, mayContact: boolean): Promise<Record<string, string>> {
  const k = await kept(cid, leadId), out: Record<string, string> = {};
  for (const f of INFO) if (k[f] && (mayContact || !['policy', 'claim'].includes(f))) out[f] = String(k[f]);
  return out;
}

const day = (v: string) => { const d = new Date(v + 'T12:00:00Z'); return /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v; };

/** What is wrong with one new answer, or null. Only answers that changed are checked. */
function wrong(k: string, v: string, sources: string[]): string | null {
  if (!v) return null;
  switch (k) {
    case 'phone': return /^[2-9]\d{2}[2-9]\d{6}$/.test(ten(v)) ? null : 'Enter a 10-digit phone number.';
    case 'email': return emailOk(v) ? null : 'This email address is not complete.';
    case 'state': return STATES.has(v) ? null : 'Enter the two-letter state.';
    case 'zip': return /^\d{5}(-\d{4})?$/.test(v) ? null : 'Enter a 5-digit ZIP.';
    case 'source': return sources.includes(v) ? null : 'Pick where the lead came from.';
    case 'payer': return v === 'cash' || v === 'insurance' ? null : 'Pick who pays.';
    case 'vin': return vinProblem(v);
    case 'miles': return /^\d{1,7}$/.test(v) ? null : 'Enter the mileage as a number.';
    case 'deductible': return /^\d{1,7}(\.\d{1,2})?$/.test(v) ? null : 'Enter the deductible as an amount.';
    case 'lossDate': return !day(v) ? 'That date is not right.'
      : v > new Date(Date.now() + 86400000).toISOString().slice(0, 10) ? 'The date of loss cannot be in the future.' : null;
  }
  return null;
}

export const vinProblem = (v: string) => vinOk(v) ? null : v.length === 17 ? 'This VIN is not valid. Check it against the car.' : 'A VIN has 17 characters.';

export interface InfoCaps { editRepairOrders: boolean }
type Refused = { code: number; error: string; field?: string };
export interface InfoSaved { changed: Array<{ field: string; from: string | null; to: string | null }>; appointments: number[]; roId: number | null; kept: string[] }

/** Save the answers that were sent. Anything not sent is left as it is. */
export async function saveLeadInfo(cid: number, leadId: number, raw: Record<string, unknown>, o: {
  caps: InfoCaps; mayContact: boolean; sources: string[]; user: { id: number; name: string };
}): Promise<Refused | InfoSaved> {
  const lead = await tqOne<RowDataPacket>(cid, 'SELECT * FROM leads WHERE id = ?', [leadId]);
  if (!lead) return { code: 404, error: 'No such lead' };
  if (lead.moved_to_company_id) return { code: 409, error: 'This lead was moved to another location. Change it there.' };
  if (lead.deleted_at) return { code: 409, error: 'That lead is deleted. Restore it first.' };
  const file = await nameOnFile(cid, lead.ro_id), before = await kept(cid, leadId);

  /* Only what differs from what is saved now. */
  const next: Record<string, string> = {}, had: Record<string, string> = {};
  for (const k of [...Object.keys(COLUMN), ...INFO]) {
    if (raw[k] === undefined) continue;
    let v = k === 'note' ? String(raw[k] ?? '').trim() : String(raw[k] ?? '').replace(/\s+/g, ' ').trim();
    if (['vin', 'plate', 'state'].includes(k)) v = v.toUpperCase();
    if (k === 'vin') v = v.replace(/[^A-Z0-9]/g, '');
    if (k === 'deductible' || k === 'miles') v = v.replace(/[$,\s]/g, '');
    if (v.length > MAX[k]) return { code: 400, error: `${LABEL[k] ?? k} is too long.`, field: k };
    const was = String((COLUMN[k] ? lead[COLUMN[k]] : before[k]) ?? '');
    if (v === was || (k === 'phone' && v && ten(v) === ten(was))) continue;
    const bad = wrong(k, v, o.sources);
    if (bad) return { code: 400, error: bad, field: k };
    if (!v && (k === 'source' || k === 'payer')) continue;
    had[k] = was; next[k] = k === 'phone' ? ten(v) : v;
  }
  const keys = Object.keys(next);
  if (!o.mayContact && keys.some(k => CONTACT.includes(k) || k === 'policy' || k === 'claim')) return { code: 403, error: 'Your role cannot change this customer\u2019s contact details.' };
  if (file && keys.some(k => k === 'vehicle' || (INFO as readonly string[]).includes(k))) {
    return { code: 409, error: `The vehicle and the claim are on RO ${file.roNumber} now. Change them there.` };
  }
  const named = next.firstName !== undefined || next.lastName !== undefined;
  const name = [next.firstName ?? lead.first_name, next.lastName ?? lead.last_name].filter(Boolean).join(' ');
  if (named) {
    if (!name) return { code: 400, error: 'Type a name.', field: 'firstName' };
    if (file?.moved) return { code: 409, error: 'The file was moved to another location. Change the name there.', field: 'firstName' };
    if (file && !o.caps.editRepairOrders) return { code: 403, error: 'This lead has a file, so the name is changed by somebody who can edit repair orders.', field: 'firstName' };
  }
  if (next.email) {
    const no = await refuseEmail(cid, next.email, 'a lead');
    if (no) return { code: 409, error: no, field: 'email' };
  }
  const tbd = raw.dropTbd === undefined || file ? null : raw.dropTbd === true ? 1 : 0;
  const tbdMoved = tbd !== null && tbd !== Number(lead.drop_tbd);
  if (!keys.length && !tbdMoved) return { changed: [], appointments: [], roId: null, kept: [] };

  const appointments = new Set<number>(), left: string[] = [];
  let touchedFile = false;
  await withTenantTx(cid, async c => {
    const sets: string[] = [], vals: unknown[] = [];
    for (const k of keys) if (COLUMN[k]) { sets.push(`${COLUMN[k]} = ?`); vals.push(next[k] || null); }
    if (tbdMoved) { sets.push('drop_tbd = ?'); vals.push(tbd); }
    if (sets.length) await c.query(`UPDATE leads SET ${sets.join(', ')} WHERE id = ?`, [...vals, leadId]);
    if (named) {
      const r = await renameEverywhere(c, leadId, name, file, o.user);
      r.appointments.forEach(a => appointments.add(a)); touchedFile ||= r.client;
    }

    /* Appointments still to come carry their own copy. One that was given a different number keeps it. */
    for (const [k, col] of [['phone', 'phone'], ['email', 'email'], ['vehicle', 'vehicle_text']] as const) {
      if (next[k] === undefined) continue;
      const [rows] = await c.query<RowDataPacket[]>(`SELECT id, ${col} AS v FROM appointments WHERE lead_id = ? AND cancelled_at IS NULL AND starts_at >= NOW() - INTERVAL 1 DAY`, [leadId]);
      const same = (v: unknown) => k === 'phone' ? ten(v) === ten(had[k]) : String(v ?? '').trim().toLowerCase() === had[k].trim().toLowerCase();
      /* No email on an appointment means the lead's is used. */
      const mine = rows.filter(r => r.v ? same(r.v) : k !== 'email').map(r => Number(r.id));
      if (mine.length) { await c.query(`UPDATE appointments SET ${col} = ? WHERE id IN (?)`, [next[k] || null, mine]); mine.forEach(a => appointments.add(a)); }
    }

    if (file) touchedFile = await contactToFile(c, file.roId, file.clientId, file.kind, next, had, !file.moved && o.caps.editRepairOrders, left, o.user) || touchedFile;
    else if (keys.some(k => k !== 'source')) await keepDraft(c, leadId, before, next, o.user);

    const said = [...new Set([...keys, ...(tbdMoved ? ['dropTbd'] : [])].map(k => LABEL[k]).filter(Boolean))];
    if (said.length) await c.query("INSERT INTO lead_events (lead_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)",
      [leadId, `Information changed: ${said.join(', ')}.`.slice(0, 500), o.user.id, o.user.name]);
  });

  const changed: InfoSaved['changed'] = keys.filter(k => LABEL[k]).map(k => ({ field: LABEL[k], from: had[k] || null, to: next[k] || null }));
  if (tbdMoved) changed.push({ field: LABEL.dropTbd, from: tbd ? null : 'Not set yet', to: tbd ? 'Not set yet' : null });
  return { changed, appointments: [...appointments], roId: touchedFile && file ? file.roId : null, kept: left };
}

/** What the work order and the rental agreement start from. */
async function keepDraft(c: PoolConnection, leadId: number, before: Record<string, string>, next: Record<string, string>, user: { name: string }): Promise<void> {
  const [[row]] = await c.query<RowDataPacket[]>('SELECT data FROM work_order_drafts WHERE lead_id = ? FOR UPDATE', [leadId]);
  const d: Record<string, string> = row?.data ? JSON.parse(String(row.data)) : { ...before };
  const put = (k: string, v: string) => { if (v) d[k] = v; else delete d[k]; };
  for (const k of [...INFO, 'phone', 'email', 'street', 'city', 'state', 'zip', 'note']) if (next[k] !== undefined) put(k, next[k]);
  if (next.payer) d.pay = next.payer === 'insurance' ? 'insurance' : 'customer';
  /* A vehicle typed over is no longer the one the VIN said. */
  if (next.vehicle !== undefined && [d.year, d.make, d.model].filter(Boolean).join(' ') !== next.vehicle) ['year', 'make', 'model'].forEach(k => delete d[k]);
  await c.query(`INSERT INTO work_order_drafts (lead_id, data, user_name, started) VALUES (?, ?, ?, 0)
    ON DUPLICATE KEY UPDATE started = IF(data IS NULL, 0, started), data = VALUES(data)`, [leadId, JSON.stringify(d), user.name]);
}

/** The customer on the file, where the file had the same thing the lead did. `left` names what differed. */
async function contactToFile(c: PoolConnection, roId: number, clientId: number | null, kind: string | null, next: Record<string, string>, had: Record<string, string>,
  may: boolean, left: string[], user: { id: number; name: string }): Promise<boolean> {
  const cols = ([['phone', 'phone'], ['email', 'email'], ['street', 'address'], ['city', 'city'], ['state', 'state'], ['zip', 'zip']] as const).filter(([k]) => next[k] !== undefined);
  if (!cols.length) return false;
  if (!clientId || kind !== 'retail' || !may) { left.push(...cols.map(([k]) => LABEL[k])); return false; }
  const [[cl]] = await c.query<RowDataPacket[]>('SELECT * FROM clients WHERE id = ? FOR UPDATE', [clientId]);
  const sets: string[] = [], vals: unknown[] = [], said: string[] = [];
  for (const [k, col] of cols) {
    const now = cl[col];
    if (now && (k === 'phone' ? ten(now) !== ten(had[k]) : String(now).trim().toLowerCase() !== had[k].trim().toLowerCase())) { left.push(LABEL[k]); continue; }
    sets.push(`${col} = ?`); vals.push(next[k] || null); said.push(LABEL[k]);
  }
  if (!sets.length) return false;
  await c.query(`UPDATE clients SET ${sets.join(', ')} WHERE id = ?`, [...vals, clientId]);
  await c.query("INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)",
    [roId, `Customer information changed on the lead: ${said.join(', ')}.`, user.id, user.name]);
  return true;
}

/** A VIN known when the lead is made. */
export async function startInfo(cid: number, leadId: number, d: Record<string, string>, user: { name: string }): Promise<void> {
  await texec(cid, 'INSERT IGNORE INTO work_order_drafts (lead_id, data, user_name, started) VALUES (?, ?, ?, 0)', [leadId, JSON.stringify(d), user.name]);
}

/**
 * The vehicle, claim and insurance on a lead, put onto the file it has just been
 * given. Called once, when the lead gets its file: after that the file is right.
 */
export async function leadInfoToFile(cid: number, leadId: number, roId: number, user: { id: number; name: string }): Promise<void> {
  try {
    const l = await tqOne<RowDataPacket>(cid, 'SELECT * FROM leads WHERE id = ?', [leadId]);
    const row = await tqOne<RowDataPacket>(cid, 'SELECT data FROM work_order_drafts WHERE lead_id = ? AND data IS NOT NULL', [leadId]);
    if (!l || !row) return;
    const d = JSON.parse(String(row.data)) as Record<string, string>;
    const t = (k: string) => String(d[k] ?? '').trim().slice(0, MAX[k]), ok = (k: string) => wrong(k, t(k), []) ? '' : t(k);
    const ins = d.pay !== 'customer', money = ins ? t('deductible').replace(/[$,\s]/g, '') : '';
    const phone = ten(l.phone);
    const w: WorkOrder = {
      name: [l.first_name, l.last_name].filter(Boolean).join(' '), phone: phone.length === 10 ? phone : '', email: String(l.email ?? ''),
      street: String(l.address ?? ''), city: String(l.city ?? ''), state: String(l.addr_state ?? ''), zip: String(l.zip ?? ''),
      vin: ok('vin'), year: /^\d{4}$/.test(t('year')) ? t('year') : '', make: t('make'), model: t('model'), byHand: false,
      color: t('color'), miles: /^\d{1,7}$/.test(t('miles').replace(/,/g, '')) ? t('miles').replace(/,/g, '') : '', plate: t('plate').toUpperCase(),
      pay: ins ? 'insurance' : 'customer', insurer: ins ? t('insurer') : '', policy: ins ? t('policy') : '', claim: ins ? t('claim') : '', lossDate: ins ? ok('lossDate') : '',
      deductible: /^\d{1,7}(\.\d{1,2})?$/.test(money) ? Math.round(Number(money) * 100) : null, due: null,
      rental: 'None', rentalNo: '', rentalDay: null, rentalMax: null, note: '', promised: 'none', promises: '', dateIn: ''
    };
    const changed = await withTenantTx(cid, c => answersToFile(c, roId, w, l.ro_link_kind === 'converted', user, 'lead'));
    if (changed) await reconcile(cid, roId, `deductible set from the lead by ${user.name}`);
  } catch (e) {
    /* The file is made. What could not be carried is still on the lead. */
    console.error('[leadinfo] could not put the lead information on the file', cid, leadId, (e as Error).message);
  }
}
