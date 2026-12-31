import crypto from 'node:crypto';
import { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { tq, tqOne, withTenantTx } from '../db/tenant';
import {
  Block, blocksOf, emailOk, endSheet, logSend, mdy, phoneText, Picture, savedForm, STATES, startSheet, usd
} from './workorder';
import { shopFacts } from './sms-status';

/**
 * The shop's own rental cars and the agreements customers sign for them.
 * Built 31 Dec 2026, a0.8.55. The same rules as a work order: the wording is the
 * shop's, the row keeps a copy of it, and what is signed is never edited.
 *
 * **The card is run on the card machine.** Only its last four digits are taken.
 * Do not add a field for the full number or the CVV.
 */

export const RENTAL_KEY = 'rental_form';
export const FUEL = ['E', '1/4', '1/2', '3/4', 'F'];
export const fuelText = (f: string) => f === 'E' ? 'Empty' : f === 'F' ? 'Full' : f ? `${f} tank` : '';
export const CARDS = ['Visa', 'Mastercard', 'American Express', 'Discover'];

export interface RentalForm {
  title: string; name: string; fed: string; address: string; phone: string; logo: string; wording: string; blocks: Block[]; hash: string;
}

export async function savedRental(cid: number): Promise<{ title: string; wording: string }> {
  const r = await tqOne<RowDataPacket>(cid, 'SELECT setting_value AS v FROM shop_settings WHERE setting_key = ?', [RENTAL_KEY]);
  try {
    const f = JSON.parse(String(r?.v || '{}')) as { title?: string; wording?: string };
    return { title: String(f.title ?? ''), wording: String(f.wording ?? '') };
  } catch { return { title: '', wording: '' }; }
}

/** The business name, address, phone, Federal ID and logo are the work order's. */
export async function shownRental(cid: number): Promise<RentalForm> {
  const [f, own] = await Promise.all([savedForm(cid), savedRental(cid)]);
  const name = f.name.trim() || (await shopFacts(cid)).shopName, title = own.title.trim() || 'Rental Agreement';
  const hash = crypto.createHash('sha256').update(JSON.stringify([title, name, f.fed, f.address, f.phone, own.wording])).digest('hex');
  return { title, name, fed: f.fed, address: f.address, phone: f.phone, logo: f.logo, wording: own.wording, blocks: blocksOf(own.wording, name), hash };
}

export function rentalProblem(f: { wording: string; address: string; phone: string }): string | null {
  if (!f.wording.trim()) return 'The rental agreement is not set up yet. An admin adds the wording under Admin, Shop settings, Rental agreement.';
  if (!f.address.trim() || !f.phone.trim()) return 'This location\u2019s address and phone number are not saved yet. An admin adds them under Admin, Shop settings, Work order.';
  return null;
}

/* ------------------------------------------------------------- the answers */

export interface Rental {
  name: string; phone: string; street: string; city: string; state: string; zip: string; email: string;
  dlState: string; dlNumber: string;
  insurer: string; policy: string; claim: string; deductible: number | null; lossDate: string; rentalDay: number | null; rentalMax: number | null;
  carId: number; outOn: string; dueOn: string; miles: number; fuel: string; note: string;
  card: string; cardName: string; cardLast4: string; cardExp: string; cardZip: string; payingFor: string;
  deposit: number | null; fees: number | null;
  /** The car as it was on the day, filled in when it is signed. */
  carNo?: string; vehicle?: string; plate?: string; vin?: string;
}

/** A run of 13 to 19 digits that passes the card checksum. */
export function hasCardNumber(s: string): boolean {
  for (const m of s.matchAll(/\d(?:[ -]?\d){12,18}/g)) {
    const d = m[0].replace(/\D/g, '');
    let sum = 0;
    for (let i = 0; i < d.length; i++) {
      let n = Number(d[d.length - 1 - i]);
      if (i % 2) { n *= 2; if (n > 9) n -= 9; }
      sum += n;
    }
    if (sum % 10 === 0) return true;
  }
  return false;
}

export function realDay(v: string): boolean {
  const d = new Date(v + 'T12:00:00Z');
  return /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** Checks every answer. Returns the clean ones, or the field and what is wrong with it. */
export function readRental(raw: Record<string, unknown>, today: string): { ok: Rental } | { field: string; error: string } {
  const s = (k: string, max: number) => String(raw[k] ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const bad = (field: string, error: string) => ({ field, error });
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
  const dlState = s('dlState', 2).toUpperCase();
  if (!STATES.has(dlState)) return bad('dlState', 'Two letters.');
  const dlNumber = s('dlNumber', 32).toUpperCase();
  if (!/^(?=.*\d)[A-Z0-9][A-Z0-9 *-]{3,31}$/.test(dlNumber)) return bad('dlNumber', 'Enter the driver\u2019s license number.');

  const insurer = s('insurer', 190), policy = s('policy', 64);
  if (!insurer) return bad('insurer', 'Enter the insurance company.');
  if (!policy) return bad('policy', 'Enter the policy number.');
  const money: Record<string, number | null> = {};
  for (const k of ['deductible', 'rentalDay', 'rentalMax', 'deposit', 'fees']) {
    const c = cents(k);
    if (c === undefined) return bad(k, 'Enter an amount.');
    money[k] = c;
  }
  const lossDate = s('lossDate', 10);
  if (lossDate && !realDay(lossDate)) return bad('lossDate', 'That date is not right.');
  if (lossDate > today) return bad('lossDate', 'The date of loss cannot be in the future.');

  const carId = Number(raw.carId) || 0;
  if (!carId) return bad('carId', 'Pick the rental car.');
  const outOn = s('outOn', 10), dueOn = s('dueOn', 10);
  if (!realDay(outOn)) return bad('outOn', 'Enter the check out date.');
  if (outOn > today) return bad('outOn', 'The check out date cannot be in the future.');
  if (dueOn && (!realDay(dueOn) || dueOn < outOn)) return bad('dueOn', 'The expected return cannot be before the check out date.');
  const miles = s('miles', 12).replace(/[,\s]/g, '');
  if (!/^\d{1,7}$/.test(miles)) return bad('miles', 'Enter the odometer reading.');
  const fuel = s('fuel', 4);
  if (!FUEL.includes(fuel)) return bad('fuel', 'Pick the fuel level.');
  const note = String(raw.note ?? '').replace(/\r\n?/g, '\n').trim().slice(0, 1000);

  const card = s('card', 20);
  if (!CARDS.includes(card)) return bad('card', 'Pick the kind of card.');
  const cardName = s('cardName', 120);
  if (!/[A-Za-z]{2}/.test(cardName)) return bad('cardName', 'Enter the name on the card.');
  const cardLast4 = String(raw.cardLast4 ?? '').replace(/\s/g, '');
  if (!/^\d{4}$/.test(cardLast4)) return bad('cardLast4', 'Enter only the last 4 digits.');
  const e = /^(0?[1-9]|1[0-2])\s*[/-]?\s*(?:20)?(\d{2})$/.exec(s('cardExp', 9));
  if (!e) return bad('cardExp', 'Enter it as month and year, like 04/28.');
  const cardExp = `${e[1].padStart(2, '0')}/${e[2]}`;
  if (`20${e[2]}-${e[1].padStart(2, '0')}` < outOn.slice(0, 7)) return bad('cardExp', 'This card has expired.');
  const cardZip = s('cardZip', 10);
  if (!/^\d{5}(-\d{4})?$/.test(cardZip)) return bad('cardZip', 'Enter a 5-digit ZIP.');
  const payingFor = s('payingFor', 120);

  for (const [k, v] of Object.entries({ name, street, city, insurer, policy, note, cardName, payingFor })) {
    if (hasCardNumber(v)) return bad(k, 'Take the card number out. Only the last 4 digits are saved.');
  }
  return { ok: {
    name, phone, street, city, state, zip, email, dlState, dlNumber, insurer, policy, claim: s('claim', 64), deductible: money.deductible, lossDate,
    rentalDay: money.rentalDay, rentalMax: money.rentalMax, carId, outOn, dueOn, miles: Number(miles), fuel, note,
    card, cardName, cardLast4, cardExp, cardZip, payingFor, deposit: money.deposit, fees: money.fees
  } };
}

/* ----------------------------------------------------------------- the PDF */

export function rentalPdf(o: {
  form: RentalForm; d: Rental; initials: string; signer: string; signedText: string; signedDay: string; by: string; ref: string;
  sig: Picture; logo: Picture | null;
}): Buffer {
  const { form, d } = o;
  const { pdf, grid } = startSheet(form, o.logo, [`Check Out Date: ${mdy(d.outOn)}`, ...(d.dueOn ? [`Expected Back: ${mdy(d.dueOn)}`] : [])]);
  grid([['Customer:', d.name, 0.6], ['Phone #:', phoneText(d.phone), 0.4]]);
  grid([['Address:', `${d.street}, ${d.city}, ${d.state} ${d.zip}`, 0.6], ['Email:', d.email, 0.4]]);
  grid([['Driver\u2019s License State:', d.dlState, 0.4], ['Number:', d.dlNumber, 0.6]]);
  grid([['Insurance:', d.insurer, 0.6], ['Policy#:', d.policy, 0.4]]);
  grid([['Claim#:', d.claim, 0.4], ['Deductible:', usd(d.deductible), 0.28], ['Date of Loss:', mdy(d.lossDate), 0.32]]);
  grid([['Rental Coverage:', [d.rentalDay !== null && `${usd(d.rentalDay)} /Day`, d.rentalMax !== null && `${usd(d.rentalMax)} /Max`].filter(Boolean).join('  '), 1]]);
  grid([['Rental #:', d.carNo ?? '', 0.25], ['Vehicle:', d.vehicle ?? '', 0.45], ['Plate:', d.plate ?? '', 0.3]]);
  grid([['VIN:', d.vin ?? '', 0.4], ['Fuel Reading:', fuelText(d.fuel), 0.3], ['Odometer:', d.miles.toLocaleString('en-US'), 0.3]]);
  grid([['Vehicle Intake Notes:', d.note.replace(/\n+/g, '; '), 1]]);
  grid([['Payment Method:', d.card, 0.4], ['Card Holder Name:', d.cardName, 0.6]]);
  grid([['Card#, last 4:', d.cardLast4, 0.3], ['Expiration Date:', d.cardExp, 0.35], ['Zip Code:', d.cardZip, 0.35]]);
  if (d.payingFor) grid([['Paying on behalf of the customer:', d.payingFor, 1]]);
  endSheet(pdf, form.blocks, { ...o, right: [['Security Deposit:', usd(d.deposit)], ['Rental Fees:', usd(d.fees)]] });
  return pdf.build({ title: `${form.title} ${o.signer}` });
}

/* ------------------------------------------------------------ out and back */

/** The agreement holding this car, if it is out. */
export async function holding(c: PoolConnection, carId: number): Promise<RowDataPacket | undefined> {
  const [r] = await c.query<RowDataPacket[]>('SELECT id, signer_name FROM rentals WHERE car_id = ? AND back_on IS NULL LIMIT 1', [carId]);
  return r[0];
}

const refuse = (error: string, statusCode = 400): never => { throw Object.assign(new Error(error), { statusCode }); };

/** Write it on the lead and on the file, which a rental made from a lead finds through the lead. */
export async function noteRental(cid: number, r: { lead_id: number | null; ro_id: number | null }, body: string, user: { id: number; name: string }): Promise<void> {
  const via = !r.ro_id && r.lead_id ? await tqOne<RowDataPacket>(cid, 'SELECT ro_id FROM leads WHERE id = ?', [r.lead_id]) : null;
  await logSend(cid, { lead_id: r.lead_id, ro_id: r.ro_id ?? (Number(via?.ro_id) || null) }, body, user);
}

export async function checkIn(cid: number, id: number, b: { on: string; miles: number; fuel: string; note: string },
  user: { id: number; name: string }): Promise<void> {
  const r = await withTenantTx(cid, async c => {
    const [[row]] = await c.query<RowDataPacket[]>(`SELECT id, car_id, lead_id, ro_id, data, DATE_FORMAT(out_on, '%Y-%m-%d') AS out_on,
      DATE_FORMAT(back_on, '%Y-%m-%d') AS back_on FROM rentals WHERE id = ? FOR UPDATE`, [id]);
    if (!row) return refuse('No such rental agreement', 404);
    if (row.back_on) return refuse('This car is already checked in.', 409);
    const d = JSON.parse(String(row.data)) as Rental;
    if (b.on < String(row.out_on)) return refuse(`It went out on ${mdy(String(row.out_on))}. The check in date cannot be before that.`);
    if (b.miles < d.miles) return refuse(`It went out at ${d.miles.toLocaleString('en-US')} miles. The odometer cannot be lower.`);
    await c.query('UPDATE rentals SET back_on = ?, back_miles = ?, back_fuel = ?, back_note = ?, back_by = ? WHERE id = ?',
      [b.on, b.miles, b.fuel, b.note || null, user.name, id]);
    await c.query('UPDATE rental_cars SET miles = ?, fuel = ? WHERE id = ?', [b.miles, b.fuel, row.car_id]);
    return { w: row as unknown as { lead_id: number | null; ro_id: number | null }, d };
  });
  await noteRental(cid, r.w, `Rental car ${r.d.carNo} checked in on ${mdy(b.on)}. Odometer ${b.miles.toLocaleString('en-US')} (out at ${r.d.miles.toLocaleString('en-US')}), ` +
    `fuel ${fuelText(b.fuel).toLowerCase()} (out at ${fuelText(r.d.fuel).toLowerCase()}).${b.note ? ` ${b.note}` : ''}`, user);
}

/** The driver took the shop's rental back when returning the customer's car, so it is not out any more. */
export async function loanerBack(cid: number, roId: number, b: { on: string; miles: number; fuel: string }, user: { id: number; name: string }): Promise<void> {
  const out = await tq<RowDataPacket[]>(cid, `SELECT id FROM rentals WHERE back_on IS NULL
    AND (ro_id = ? OR lead_id IN (SELECT id FROM leads WHERE ro_id = ?))`, [roId, roId]);
  if (out.length === 1) await checkIn(cid, Number(out[0].id), { ...b, note: '' }, user);
}
