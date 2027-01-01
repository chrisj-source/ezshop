import crypto from 'node:crypto';
import { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { tq, tqOne, texec } from '../db/tenant';
import { config } from '../config';
import { PdfDoc, textWidth, wrap } from './pdfdoc';
import { shopFacts } from './sms-status';

/**
 * Work orders a customer signs on a phone. Built 29 Dec 2026, a0.8.39.
 *
 * - **The wording is the shop's.** Nothing here supplies any: the screen will not
 *   open until the shop has saved its own (Admin, Shop settings, Work order).
 * - **The row keeps a copy of the wording and the answers**, never a reference.
 * - **Signed once, never edited.** A change is a new one, and both stay.
 */

/* ---------------------------------------------------------------- the form */

export const FORM_KEY = 'work_order_form';
export const LOGO_KEY = 'work_order_logo';

export interface Form { title: string; name: string; fed: string; wording: string }
export interface Block { kind: 'text' | 'initial'; heading: string; body: string }
export interface ShownForm extends Form {
  address: string; phone: string; logo: string; blocks: Block[]; hash: string;
}

/** What the shop saved, or empty strings. */
export async function savedForm(cid: number): Promise<Form & { address: string; phone: string; logo: string }> {
  const rows = await tq<RowDataPacket[]>(cid,
    'SELECT setting_key, setting_value FROM shop_settings WHERE setting_key IN (?, ?, ?, ?)',
    [FORM_KEY, LOGO_KEY, 'shop_address', 'shop_phone']);
  const s = new Map(rows.map(r => [String(r.setting_key), String(r.setting_value ?? '')]));
  let f: Partial<Form> = {};
  try { f = JSON.parse(s.get(FORM_KEY) || '{}'); } catch { /* treated as not set up */ }
  return {
    title: String(f.title ?? ''), name: String(f.name ?? ''), fed: String(f.fed ?? ''), wording: String(f.wording ?? ''),
    address: s.get('shop_address') ?? '', phone: s.get('shop_phone') ?? '', logo: s.get(LOGO_KEY) ?? ''
  };
}

/**
 * Paragraphs are separated by an empty line. A paragraph whose first line ends
 * in a colon, with more under it, has that line as its heading. A paragraph that
 * starts with [initial] is one the customer initials.
 */
export function blocksOf(wording: string, shopName: string): Block[] {
  return wording.replace(/\r\n?/g, '\n').split(/\n\s*\n/).map(p => p.trim()).filter(Boolean).map(p => {
    let text = p.replace(/\[\s*shop name\s*\]/gi, shopName);
    const initial = /^\[\s*initials?\s*\]\s*/i.test(text);
    text = text.replace(/^\[\s*initials?\s*\]\s*/i, '');
    const lines = text.split('\n');
    const heading = lines.length > 1 && /:\s*$/.test(lines[0]) && lines[0].length <= 120 ? lines.shift()!.trim() : '';
    return { kind: initial ? 'initial' : 'text', heading, body: lines.join(' ').replace(/\s+/g, ' ').trim() } as Block;
  });
}

/** What is missing before anybody can sign, or null. */
export function formProblem(f: { wording: string; address: string; phone: string }): string | null {
  const need = [!f.wording.trim() && 'the wording', !f.address.trim() && 'this location\u2019s address', !f.phone.trim() && 'this location\u2019s phone number']
    .filter(Boolean) as string[];
  return need.length ? `The work order is not set up yet. An admin adds ${need.join(', ')} under Admin, Shop settings, Work order.` : null;
}

export async function shownForm(cid: number): Promise<ShownForm> {
  const f = await savedForm(cid);
  const name = f.name.trim() || (await shopFacts(cid)).shopName;
  const title = f.title.trim() || 'Work order';
  const blocks = blocksOf(f.wording, name);
  const hash = crypto.createHash('sha256').update(JSON.stringify([title, name, f.fed, f.address, f.phone, f.wording])).digest('hex');
  return { ...f, title, name, blocks, hash };
}

/* ------------------------------------------------------------- the answers */

export const RENTALS = ['Enterprise', 'Avis', 'Budget', 'Hertz', 'Loaner', 'None'];
export const rentalLabel = (r: string) => r === 'Loaner' ? 'Shop rental' : r;

export const STATES = new Set(('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA ' +
  'PR RI SC SD TN TX UT VT VA VI WA WV WI WY').split(' '));

export interface WorkOrder {
  name: string; phone: string; street: string; city: string; state: string; zip: string; email: string;
  vin: string; year: string; make: string; model: string;
  /** The lookup was down, so staff typed the year, make and model. */
  byHand: boolean;
  color: string; miles: string; plate: string;
  pay: 'insurance' | 'customer';
  insurer: string; policy: string; claim: string; lossDate: string;
  deductible: number | null; due: number | null;
  rental: string; rentalNo: string; rentalDay: number | null; rentalMax: number | null;
  note: string; promised: 'yes' | 'none'; promises: string; dateIn: string;
}

const DRAFT_KEYS = ['name', 'phone', 'street', 'city', 'state', 'zip', 'email', 'vin', 'year', 'make', 'model', 'color', 'miles', 'plate', 'pay',
  'insurer', 'policy', 'claim', 'lossDate', 'deductible', 'due', 'rental', 'rentalNo', 'rentalDay', 'rentalMax', 'note', 'promised', 'promises', 'dateIn'];

/** Answers as typed, finished or not, to fill the form in with next time. */
export function readDraft(raw: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of DRAFT_KEYS) {
    const v = String(raw[k] ?? '').trim().slice(0, 1000);
    if (v) out[k] = v;
  }
  return out;
}

/** The ninth character of a VIN is worked out from the other sixteen. */
export function vinOk(vin: string): boolean {
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) return false;
  const map = '0123456789.ABCDEFGH..JKLMN.P.R..STUVWXYZ';
  const weight = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += (map.indexOf(vin[i]) % 10) * weight[i];
  const r = sum % 11;
  return vin[8] === (r === 10 ? 'X' : String(r));
}

const EMAIL = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/;
export const emailOk = (s: string) => s.length <= 190 && EMAIL.test(s);

/** Checks every answer. Returns the clean ones, or the field and what is wrong with it. */
export function readAnswers(raw: Record<string, unknown>): { ok: WorkOrder } | { field: string; error: string } {
  const s = (k: string, max: number) => String(raw[k] ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const bad = (field: string, error: string) => ({ field, error });
  const day = (k: string) => {
    const v = s(k, 10);
    if (!v) return '';
    const d = new Date(v + 'T12:00:00Z');
    return /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? v : null;
  };
  const cents = (k: string): number | null | undefined => {
    const v = s(k, 20).replace(/[$,\s]/g, '');
    if (!v) return null;
    return /^\d{1,7}(\.\d{1,2})?$/.test(v) ? Math.round(Number(v) * 100) : undefined;
  };

  const name = s('name', 160);
  if (!/\S+\s+\S+/.test(name)) return bad('name', 'Enter a first and last name.');
  const phone = s('phone', 32).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(phone)) return bad('phone', 'Enter a 10-digit phone number.');
  const street = s('street', 190);
  if (!/\d/.test(street) || !/[A-Za-z]{2}/.test(street)) return bad('street', 'Enter the street number and name.');
  const city = s('city', 90);
  if (!/[A-Za-z]{2}/.test(city)) return bad('city', 'Enter the city.');
  const state = s('state', 2).toUpperCase();
  if (!STATES.has(state)) return bad('state', 'Enter the two-letter state.');
  const zip = s('zip', 10);
  if (!/^\d{5}(-\d{4})?$/.test(zip)) return bad('zip', 'Enter a 5-digit ZIP.');
  const email = s('email', 190);
  if (email && !emailOk(email)) return bad('email', 'This email address is not complete.');

  const vin = s('vin', 24).toUpperCase();
  if (!vinOk(vin)) return bad('vin', vin.length === 17 ? 'This VIN is not valid. Check it against the car.' : 'A VIN has 17 characters.');
  const year = s('year', 4), make = s('make', 64), model = s('model', 96);
  const y = Number(year);
  if (!/^\d{4}$/.test(year) || y < 1980 || y > new Date().getFullYear() + 2) return bad('year', 'Enter the year.');
  if (!make) return bad('make', 'Enter the make.');
  if (!model) return bad('model', 'Enter the model.');
  const color = s('color', 64);
  if (!color) return bad('color', 'Enter the color.');
  const miles = s('miles', 12).replace(/[,\s]/g, '');
  if (miles && !/^\d{1,7}$/.test(miles)) return bad('miles', 'Enter the mileage as a number.');

  const pay = s('pay', 12);
  if (pay !== 'insurance' && pay !== 'customer') return bad('pay', 'Pick who is paying.');
  const ins = pay === 'insurance';
  const policy = ins ? s('policy', 64) : '';
  if (ins && !policy) return bad('policy', 'Enter the policy number.');
  const deductible = ins ? cents('deductible') : null;
  if (deductible === undefined) return bad('deductible', 'Enter the deductible as an amount.');
  const due = ins ? cents('due') : null;
  if (due === undefined || (ins && due === null)) return bad('due', 'Enter an amount. Enter 0 if nothing is due.');
  const lossDate = ins ? day('lossDate') : '';
  if (lossDate === null) return bad('lossDate', 'That date is not right.');
  if (lossDate && lossDate > new Date(Date.now() + 86400000).toISOString().slice(0, 10)) return bad('lossDate', 'The date of loss cannot be in the future.');

  const rental = s('rental', 16);
  if (!RENTALS.includes(rental)) return bad('rental', 'Pick the rental, or None.');
  const rentalDay = cents('rentalDay'), rentalMax = cents('rentalMax');
  if (rentalDay === undefined) return bad('rentalDay', 'Enter an amount.');
  if (rentalMax === undefined) return bad('rentalMax', 'Enter an amount.');

  const promised = s('promised', 4);
  if (promised !== 'yes' && promised !== 'none') return bad('promised', 'Pick None, or Yes and write what was promised.');
  const promises = promised === 'yes'
    ? String(raw.promises ?? '').split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n').slice(0, 1000) : '';
  if (promised === 'yes' && !promises) return bad('promised', 'Write what was promised.');
  if (promises.split('\n').some(l => l.length > 255)) return bad('promised', 'One promise is too long. Put each promise on its own line, under 255 characters.');
  const dateIn = day('dateIn');
  if (dateIn === null) return bad('dateIn', 'That date is not right.');

  return { ok: {
    name, phone, street, city, state, zip, email, vin, year, make, model, byHand: raw.byHand === true,
    color, miles, plate: s('plate', 16).toUpperCase(), pay,
    insurer: ins ? s('insurer', 190) : '', policy, claim: ins ? s('claim', 64) : '', lossDate, deductible, due,
    rental, rentalNo: rental === 'None' ? '' : s('rentalNo', 64), rentalDay, rentalMax,
    note: s('note', 1000), promised, promises, dateIn
  } };
}

export const usd = (c: number | null) => c === null ? '' : '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const phoneText = (p: string) => p.length === 10 ? `(${p.slice(0, 3)}) ${p.slice(3, 6)}-${p.slice(6)}` : p;
export const mdy = (ymd: string) => ymd ? `${ymd.slice(5, 7)}/${ymd.slice(8, 10)}/${ymd.slice(0, 4)}` : '';
export const carOf = (d: WorkOrder) => [d.year, d.make, d.model].filter(Boolean).join(' ');

/* ----------------------------------------------------------------- the PDF */

export interface Picture { jpeg: Buffer; w: number; h: number }
type Head = { name: string; title: string; address: string; phone: string; fed: string };
const L = 40, R = 572, W = R - L;

/** The page every signed form starts from: logo, business, title, and `corner` at the top right. */
export function startSheet(form: Head, logo: Picture | null, corner: string[]) {
  const pdf = new PdfDoc();
  const center = (s: string, size: number, font: 'regular' | 'bold') => {
    for (const line of wrap(s, size, W, font)) {
      pdf.text(L + Math.max(0, (W - textWidth(line, size, font)) / 2), pdf.y, line, size, font);
      pdf.y += size * 1.35;
    }
  };
  pdf.y = 34;
  corner.forEach((t, i) => pdf.text(R - Math.max(118, textWidth(t, 10, 'bold')), pdf.y + i * 14, t, 10, 'bold'));
  if (logo) {
    const w = logo.w * Math.min(170 / logo.w, 60 / logo.h);
    pdf.y += pdf.image(logo.jpeg, logo.w, logo.h, L + (W - w) / 2, pdf.y, 170, 60) + 6;
  } else if (corner.length > 1) pdf.y += corner.length * 14;
  center(form.name, 15, 'bold');
  center(form.title, 13, 'bold');
  center([form.address.replace(/\s*\n\s*/g, ', '), form.phone && `Phone ${form.phone}`, form.fed && `Federal ID: ${form.fed}`].filter(Boolean).join(' / '), 9, 'regular');
  pdf.y += 8;

  /* Each cell: label, value, share of the width. A long value wraps in its cell. */
  const grid = (cells: Array<[string, string, number]>) => {
    let x = L + 3;
    const size = 9, lead = 12;
    const drawn = cells.map(([label, value, share]) => {
      const cw = W * share - 8, lw = textWidth(label, size, 'bold') + 4;
      const at = { x, label, lw, lines: wrap(value, size, Math.max(40, cw - lw)) };
      x += W * share;
      return at;
    });
    const h = Math.max(...drawn.map(c => c.lines.length)) * lead + 6;
    pdf.room(h);
    pdf.rule(L, pdf.y, R, 0.35, 0.6);
    for (const c of drawn) {
      pdf.text(c.x, pdf.y + 4, c.label, size, 'bold');
      c.lines.forEach((l, i) => pdf.text(c.x + c.lw, pdf.y + 4 + i * lead, l, size));
    }
    pdf.y += h;
  };
  return { pdf, grid };
}

/** The wording, then the name, date and signature. `right` is what sits beside the signature. */
export function endSheet(pdf: PdfDoc, blocks: Block[], o: {
  initials: string; signer: string; signedText: string; signedDay: string; by: string; ref: string; sig: Picture; right: Array<[string, string]>;
}): number {
  pdf.rule(L, pdf.y, R, 0.35, 0.6);
  pdf.y += 9;
  const size = 8.5;
  for (const b of blocks) {
    const lines = wrap(b.body, size, W).length;
    /* A heading or a set of initials never sits alone at the foot of a page. */
    if (b.heading || b.kind === 'initial') pdf.room(Math.min(lines + 1, 4) * size * 1.4);
    if (b.kind === 'initial') pdf.para(`Initial: ${o.initials}`, size + 0.5, 'bold', 0, L, W);
    if (b.heading) pdf.para(b.heading, size, 'bold', 0, L, W);
    pdf.para(b.body, size, 'regular', 0, L, W);
    pdf.y += 5;
  }

  pdf.room(118);
  pdf.y += 10;
  pdf.text(L, pdf.y, 'First & Last Name:', 9.5, 'bold'); pdf.text(L + 96, pdf.y, o.signer, 10);
  pdf.text(R - 180, pdf.y, 'Date:', 9.5, 'bold'); pdf.text(R - 150, pdf.y, o.signedDay, 10);
  pdf.y += 14; pdf.rule(L, pdf.y, R - 200, 0, 0.75); pdf.rule(R - 180, pdf.y, R, 0, 0.75);
  pdf.y += 8;
  const top = pdf.y;
  pdf.image(o.sig.jpeg, o.sig.w, o.sig.h, L + 60, top, 230, 52);
  pdf.y = top + 44;
  pdf.text(L, pdf.y, 'Signature:', 9.5, 'bold');
  o.right.forEach(([label, value], i) => {
    const y = pdf.y - (o.right.length - 1 - i) * 22;
    pdf.text(R - 180, y, label, 9.5, 'bold'); pdf.text(R - 96, y, value, 10);
    pdf.rule(R - 180, y + 14, R, 0, 0.75);
  });
  pdf.y += 14; pdf.rule(L, pdf.y, R - 200, 0, 0.75);
  return pdf.footer((n, of) => `Signed on screen by ${o.signer}, ${o.signedText}. Presented by ${o.by}. ${o.ref}. Page ${n} of ${of}`, L);
}

export function buildPdf(o: {
  form: ShownForm; d: WorkOrder; initials: string; signer: string; signedText: string; signedDay: string;
  by: string; ref: string; sig: Picture; logo: Picture | null;
}): { buf: Buffer; pages: number } {
  const { form, d } = o;
  const { pdf, grid } = startSheet(form, o.logo, d.dateIn ? [`Date In: ${mdy(d.dateIn)}`] : []);
  grid([['Customer:', d.name, 0.6], ['Phone #:', phoneText(d.phone), 0.4]]);
  grid([['Address:', `${d.street}, ${d.city}, ${d.state} ${d.zip}`, 0.6], ['Email:', d.email, 0.4]]);
  grid([['Vehicle Color/Yr/Make/Model:', `${d.color} ${carOf(d)}`, 1]]);
  grid([['VIN:', d.vin, 0.45], ['Plate:', d.plate, 0.25], ['Mileage:', d.miles ? Number(d.miles).toLocaleString('en-US') : '', 0.3]]);
  if (d.pay === 'insurance') {
    grid([['Insurance:', d.insurer, 0.6], ['Policy#:', d.policy, 0.4]]);
    grid([['Claim#:', d.claim, 0.4], ['Deductible:', usd(d.deductible), 0.28], ['Date of Loss:', mdy(d.lossDate), 0.32]]);
  } else grid([['Insurance:', 'None. The customer is paying.', 1]]);
  const cover = [d.rentalDay !== null && `${usd(d.rentalDay)} /Day`, d.rentalMax !== null && `${usd(d.rentalMax)} /Max`].filter(Boolean).join('  ');
  grid([['Rental Coverage:', cover, 0.55], ['Rental#:', [rentalLabel(d.rental), d.rentalNo].filter(Boolean).join(' '), 0.45]]);
  grid([['Additional/Damage Note:', d.note, 1]]);
  grid([['Promises:', d.promised === 'none' ? 'None' : d.promises.split('\n').join('; '), 1]]);
  const pages = endSheet(pdf, form.blocks, { ...o, right: d.pay === 'insurance' ? [['Deductible Due:', usd(d.due)]] : [] });
  return { buf: pdf.build({ title: `${form.title} ${o.signer}` }), pages };
}

/* ---------------------------------------------------- the customer's link */

export const LINK_DAYS = 30;

/** What a link opens. Part of what is signed, so one kind never opens the other. */
export type LinkKind = 'work-order' | 'rental';

const signLink = (what: LinkKind, cid: number, id: number, until: number) =>
  crypto.createHmac('sha256', config.cookieSecret).update(`${what}|${cid}|${id}|${until}`).digest('base64url').slice(0, 24);

/** Signed, not stored: which shop, which work order, and the day it stops. */
export function customerLink(cid: number, id: number, what: LinkKind = 'work-order'): string {
  const until = Math.floor(Date.now() / 86400000) + LINK_DAYS;
  return `${config.appUrl}/${what === 'rental' ? 'r' : 'w'}/${cid.toString(36)}.${id.toString(36)}.${until.toString(36)}.${signLink(what, cid, id, until)}`;
}

export function readLink(code: string, what: LinkKind = 'work-order'): { cid: number; id: number } | null {
  const m = /^([0-9a-z]{1,8})\.([0-9a-z]{1,10})\.([0-9a-z]{1,6})\.([A-Za-z0-9_-]{24})$/.exec(code);
  if (!m) return null;
  const [cid, id, until] = [m[1], m[2], m[3]].map(v => parseInt(v, 36));
  if (!crypto.timingSafeEqual(Buffer.from(m[4]), Buffer.from(signLink(what, cid, id, until)))) return null;
  return Math.floor(Date.now() / 86400000) > until ? null : { cid, id };
}

/** Where the signed PDF is on disk: the lead's copy, or the file's. */
export async function pdfKey(cid: number, id: number): Promise<string | null> {
  const r = await tqOne<RowDataPacket>(cid, `
    SELECT l.storage_key AS a, d.storage_key AS b FROM work_orders w
      LEFT JOIN lead_documents l ON l.id = w.lead_document_id AND l.deleted_at IS NULL
      LEFT JOIN documents d ON d.id = w.document_id AND d.deleted_at IS NULL
     WHERE w.id = ?`, [id]);
  return String(r?.a || r?.b || '') || null;
}

/* ------------------------------------------------- onto the repair order */

/**
 * Put what was signed onto the file. `correct` is true when the customer signed
 * for this very file, or the file was made from the lead: what they signed wins.
 * Otherwise (a lead linked to a file that already existed) only blanks are filled.
 * Returns true when the money on the file changed, so the caller re-settles pay.
 *
 * `from` is 'lead' for what staff typed on the lead and nobody signed: its rental
 * and promises are left alone, and a note is written only if something differs.
 */
export async function answersToFile(c: PoolConnection, roId: number, d: WorkOrder, correct: boolean,
  user: { id: number; name: string }, from: 'signed' | 'lead' = 'signed'): Promise<boolean> {
  const src = from === 'lead' ? 'the lead' : 'the work order', filled: string[] = [];
  const [[r]] = await c.query<RowDataPacket[]>(`
    SELECT r.client_id, r.vehicle_id, r.insurer_client_id, r.claim_number, r.policy_number, DATE_FORMAT(r.date_of_loss, '%Y-%m-%d') AS date_of_loss,
           r.rental_provider, r.deductible_cents, r.closed_at,
           c.kind, c.name, c.phone, c.email, c.address, c.city, c.state, c.zip, i.name AS insurer,
           (SELECT COUNT(*) FROM repair_orders o WHERE o.client_id = r.client_id AND o.id <> r.id) AS others,
           v.vin, v.year, v.make, v.model, v.color, v.plate, v.mileage
      FROM repair_orders r LEFT JOIN clients c ON c.id = r.client_id LEFT JOIN clients i ON i.id = r.insurer_client_id
      LEFT JOIN vehicles v ON v.id = r.vehicle_id WHERE r.id = ? FOR UPDATE`, [roId]);
  if (!r) return false;
  const said: string[] = [];
  const same = (a: unknown, b: unknown) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
  const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');

  /** Works out the columns to write in one table, and says each one in the note. */
  const pick = (rows: Array<[col: string, label: string, now: unknown, signed: string, phone?: boolean]>) => {
    const cols: string[] = [], vals: unknown[] = [];
    for (const [col, label, now, signed, phone] of rows) {
      if (!signed || (phone ? digits(now) === signed : same(now, signed))) continue;
      const blank = now === null || now === undefined || String(now).trim() === '';
      if (!blank && !correct) { said.push(`The file\u2019s ${label} is ${String(now)}; ${src} says ${signed}`); continue; }
      cols.push(col); vals.push(signed); if (blank) filled.push(label);
      if (!blank) said.push(`${label[0].toUpperCase() + label.slice(1)} changed from ${String(now)} to ${signed}`);
    }
    return { cols, vals };
  };
  const write = async (table: string, id: number, p: { cols: string[]; vals: unknown[] }) => {
    if (p.cols.length) await c.query(`UPDATE ${table} SET ${p.cols.map(x => `${x} = ?`).join(', ')} WHERE id = ?`, [...p.vals, id]);
  };

  /* A wholesale account is shared by its other files, so it is never written here. */
  if (!r.client_id) {
    const [n] = await c.query<ResultSetHeader>(
      "INSERT INTO clients (kind, name, phone, email, address, city, state, zip) VALUES ('retail', ?, ?, ?, ?, ?, ?, ?)",
      [d.name, d.phone, d.email || null, d.street, d.city, d.state, d.zip]);
    await c.query('UPDATE repair_orders SET client_id = ? WHERE id = ?', [n.insertId, roId]);
    r.client_id = n.insertId;
  } else if (r.kind === 'retail') {
    const cl: Parameters<typeof pick>[0] = [['phone', 'phone', r.phone, d.phone, true], ['email', 'email', r.email, d.email],
      ['address', 'address', r.address, d.street], ['city', 'city', r.city, d.city], ['state', 'state', r.state, d.state], ['zip', 'ZIP', r.zip, d.zip]];
    /* Renaming a customer with other files would rename them there too. */
    if (Number(r.others) > 0) { if (!same(r.name, d.name)) said.push(`The file\u2019s customer is ${r.name}; ${src} says ${d.name}`); }
    else cl.unshift(['name', 'customer', r.name, d.name]);
    await write('clients', Number(r.client_id), pick(cl));
  }

  const car = pick([['vin', 'VIN', r.vin, d.vin], ['year', 'year', r.year, d.year], ['make', 'make', r.make, d.make], ['model', 'model', r.model, d.model],
    ['color', 'color', r.color, d.color], ['plate', 'plate', r.plate, d.plate], ['mileage', 'mileage', r.mileage, d.miles]]);
  if (r.vehicle_id) await write('vehicles', Number(r.vehicle_id), car);
  else {
    const [v] = await c.query<ResultSetHeader>(
      `INSERT INTO vehicles (client_id${car.cols.map(x => ', ' + x).join('')}) VALUES (?${car.cols.map(() => ', ?').join('')})`, [r.client_id, ...car.vals]);
    await c.query('UPDATE repair_orders SET vehicle_id = ? WHERE id = ?', [v.insertId, roId]);
  }

  const ro = pick([['policy_number', 'policy number', r.policy_number, d.policy], ['claim_number', 'claim number', r.claim_number, d.claim],
    ['date_of_loss', 'date of loss', r.date_of_loss, d.lossDate]]);
  if (d.insurer && !same(r.insurer, d.insurer)) {
    if (r.insurer_client_id) said.push(`The file\u2019s insurance company is ${r.insurer}; ${src} says ${d.insurer}`);
    else {
      const [hit] = await c.query<RowDataPacket[]>("SELECT id FROM clients WHERE kind = 'insurance' AND name = ? LIMIT 1", [d.insurer]);
      const id = hit.length ? Number(hit[0].id)
        : (await c.query<ResultSetHeader>("INSERT INTO clients (kind, name) VALUES ('insurance', ?)", [d.insurer]))[0].insertId;
      ro.cols.push('insurer_client_id'); ro.vals.push(id); filled.push('insurance company');
    }
  }
  if (from === 'lead') { /* Nothing was asked about a rental. */ }
  else if (d.rental !== 'None') {
    if (!r.rental_provider) { ro.cols.push('rental_provider'); ro.vals.push(d.rental); }
    else if (r.rental_provider !== d.rental) said.push(`The file\u2019s rental is ${rentalLabel(String(r.rental_provider))}; the work order says ${rentalLabel(d.rental)}`);
  } else if (r.rental_provider) said.push(`The file\u2019s rental is ${rentalLabel(String(r.rental_provider))}; the work order says none`);

  /* Money only goes onto an open file with no deductible yet. One already there is
     somebody's decision, and it moves the commission. */
  let money = false;
  if (d.pay === 'insurance') {
    const owed = Math.max(d.deductible ?? 0, d.due ?? 0);
    if (owed && !Number(r.deductible_cents) && !r.closed_at) {
      ro.cols.push('deductible_cents', 'deductible_collect', 'deductible_charge_cents'); ro.vals.push(owed, d.due ? 1 : 0, d.due ?? 0);
      money = true; filled.push('deductible');
    } else if (owed && Number(r.deductible_cents) !== owed) {
      said.push(`The file\u2019s deductible is ${usd(Number(r.deductible_cents))}; ${src} says ${usd(owed)}`);
    }
  }
  await write('repair_orders', roId, ro);

  for (const p of d.promises.split('\n').filter(Boolean)) {
    const [had] = await c.query<RowDataPacket[]>('SELECT id FROM ro_promises WHERE ro_id = ? AND body = ? LIMIT 1', [roId, p]);
    if (!had.length) await c.query('INSERT INTO ro_promises (ro_id, body, created_by) VALUES (?, ?, ?)', [roId, p, user.id]);
  }

  if (from === 'lead') {
    const all = [...(filled.length ? [`From the lead: ${filled.join(', ')}`] : []), ...said];
    if (all.length) await c.query("INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)", [roId, all.map(s => s + '.').join(' '), user.id, user.name]);
    return money;
  }
  const line = [`Work order signed by ${d.name}.`,
    d.pay === 'insurance' ? `Deductible due ${usd(d.due)}.` : 'The customer is paying.',
    `Rental: ${[rentalLabel(d.rental), d.rentalNo].filter(Boolean).join(' ')}.`,
    d.promises ? `Promised: ${d.promises.split('\n').join('; ')}.` : 'No promises.',
    ...said.map(s => s + '.')].join(' ');
  await c.query("INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)", [roId, line, user.id, user.name]);
  return money;
}

/** True for a document that is a customer's signed copy. Those are never deleted. */
export async function isSigned(cid: number, col: 'lead_document_id' | 'document_id', id: number): Promise<boolean> {
  return !!(await tqOne<RowDataPacket>(cid, `SELECT id FROM work_orders WHERE ${col} = ? LIMIT 1`, [id]));
}

export async function logSend(cid: number, w: { lead_id: number | null; ro_id: number | null }, body: string, user: { id: number; name: string }): Promise<void> {
  if (w.lead_id) await texec(cid, "INSERT INTO lead_events (lead_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)", [w.lead_id, body, user.id, user.name]);
  if (w.ro_id) await texec(cid, "INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)", [w.ro_id, body, user.id, user.name]);
}
