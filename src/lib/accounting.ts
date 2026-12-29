import { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { tq, tqOne, withTenantTx } from '../db/tenant';
import { capsAt, Ctx } from '../middleware/context';
import { Actor, auditIn } from './audit';
import { settleCosts } from './filecosts';
import { groupOf, shopsInGroup } from './locations';
import { checkPayment, Method, METHOD_LABEL, METHODS, recount } from './payments';

/**
 * Accounting: vendor bills in, payments in, for the main shop and its sub
 * locations on one screen.
 *
 * Every location keeps its own database and its own permissions. A person sees
 * a location here only when they work there, or opened the shop as the Easy Shop
 * administrator, and only for what their roles THERE allow. Nothing is stored
 * across locations: each entry is written to the location its car is at.
 */

export type What = 'bills' | 'payments';
export class AccountingError extends Error { constructor(message: string, public code = 400) { super(message); } }

export interface Place {
  id: number; name: string; main: boolean;
  viewBills: boolean; enterBills: boolean;
  viewPayments: boolean; recordPayments: boolean; editPayments: boolean;
}

export const BILL_KINDS = ['parts', 'sublet', 'other'] as const;
export type BillKind = typeof BILL_KINDS[number];
const KIND_LABEL: Record<BillKind, string> = { parts: 'Parts', sublet: 'Sublet', other: 'Other' };
export const PAID_BY = ['check', 'card', 'cash', 'eft'] as const;
export const MAX_ROWS = 500;

const usd = (c: number) => (c < 0 ? '-$' : '$') + (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const low = (s: unknown) => String(s ?? '').trim().toLowerCase();
const cut = (s: unknown, n: number) => String(s ?? '').trim().slice(0, n);
const day = (v: unknown) => v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null;
function isDay(v: string): boolean {
  if (!/^20\d{2}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(v + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}
/** Tomorrow in UTC, so an evening in Texas is never called the future. */
const isFuture = (v: string) => v > new Date(Date.now() + 24 * 3600_000).toISOString().slice(0, 10);

/* ------------------------------------------------------------- locations */

export async function placesOf(ctx: Ctx): Promise<{ places: Place[]; noAccess: string[] }> {
  const own = ctx.company!;
  const g = await groupOf(own.id);
  const shops = g ? (await shopsInGroup(g.id)).map(s => ({ id: Number(s.id), name: String(s.name), status: String(s.status), main: Number(s.is_parent) === 1 }))
    : [{ id: own.id, name: own.name, status: own.status, main: true }];
  const asAdmin = ctx.impersonating && ctx.isPlatformOwner;
  const places: Place[] = [], noAccess: string[] = [];
  for (const s of shops) {
    if (s.id !== own.id && s.status === 'suspended') continue;
    /* An administrator inside the shop is its owner, here and at the others. */
    const c = s.id === own.id || asAdmin ? ctx.caps : await capsAt(ctx.user.id, s.id);
    const all = c.seesAllRepairOrders;
    const p: Place = { id: s.id, name: s.name, main: s.main,
      viewBills: all && (c.viewBills || c.enterBills), enterBills: all && c.enterBills,
      viewPayments: all && c.viewPayments, recordPayments: all && c.recordPayments, editPayments: all && c.editPayments };
    if (p.viewBills || p.viewPayments || p.recordPayments) places.push(p); else noAccess.push(s.name);
  }
  return { places, noAccess };
}

/** The locations a request is about: one of them, or every one this person may use for it. */
export function pickPlaces(places: Place[], asked: unknown, may: (p: Place) => boolean): Place[] {
  const ok = places.filter(may);
  if (asked === undefined || asked === null || asked === '' || asked === 'all') return ok;
  const one = ok.filter(p => p.id === Number(asked));
  if (!one.length) throw new AccountingError('You do not have access to that at this location.', 403);
  return one;
}

/* ------------------------------------------------------------------ cars */

export interface Car {
  placeId: number; place: string; id: number; roNumber: string; vehicle: string; customer: string | null; vin: string | null;
  closed: boolean; approvalCents: number; paidCents: number; partsCents: number; subletCents: number;
}
const CAR = `r.id, r.ro_number, r.closed_at, r.close_date, r.amount_cents, r.paid_cents, r.parts_cost_cents, r.sublet_cost_cents,
  c.name AS customer, v.vin, CONCAT_WS(' ', v.year, v.make, v.model) AS vehicle
  FROM repair_orders r LEFT JOIN clients c ON c.id = r.client_id LEFT JOIN vehicles v ON v.id = r.vehicle_id
  WHERE r.voided_at IS NULL AND r.moved_to_company_id IS NULL`;
const car = (p: Place, r: RowDataPacket): Car => ({ placeId: p.id, place: p.name, id: Number(r.id), roNumber: String(r.ro_number),
  vehicle: String(r.vehicle ?? '').trim(), customer: r.customer ?? null, vin: r.vin ?? null, closed: !!(r.closed_at || r.close_date),
  approvalCents: Number(r.amount_cents), paidCents: Number(r.paid_cents), partsCents: Number(r.parts_cost_cents), subletCents: Number(r.sublet_cost_cents) });

/** What the browser may have of a car. Money only as far as the person's rights at that location. */
export function shownCar(c: Car, p: Place) {
  return { placeId: c.placeId, place: c.place, id: c.id, roNumber: c.roNumber, vehicle: c.vehicle, customer: c.customer,
    vinEnd: c.vin ? c.vin.slice(-8) : null, closed: c.closed,
    owedCents: p.viewPayments ? c.approvalCents - c.paidCents : undefined, approvalCents: p.viewPayments ? c.approvalCents : undefined };
}

const like = (q: string) => `%${q.replace(/[\\%_]/g, m => '\\' + m)}%`;

export async function findCars(places: Place[], q: string): Promise<Array<ReturnType<typeof shownCar>>> {
  const words = q.trim().split(/\s+/).filter(Boolean).slice(0, 5);
  if (!words.length) return [];
  const each = words.map(() => `CONCAT_WS(' ', r.ro_number, v.vin, c.name, v.year, v.make, v.model) LIKE ?`).join(' AND ');
  const lists = await Promise.all(places.map(async p => (await tq<RowDataPacket[]>(p.id,
    `SELECT ${CAR} AND ${each} ORDER BY (r.ro_number = ?) DESC, r.closed_at IS NOT NULL, r.opened_at DESC LIMIT 15`,
    [...words.map(like), q.trim()])).map(r => shownCar(car(p, r), p))));
  return lists.flat();
}

/** RO number, the whole VIN, or its last six or eight, against the cars at these locations. */
async function carsByText(places: Place[], texts: string[], ids: Array<{ placeId: number; roId: number }>) {
  const keys = [...new Set(texts.map(t => t.trim().toUpperCase()).filter(Boolean))];
  const byText = new Map<string, Car[]>(), byId = new Map<string, Car>();
  for (const p of places) {
    const want = ids.filter(i => i.placeId === p.id).map(i => i.roId);
    if (!keys.length && !want.length) continue;
    const list = (await tq<RowDataPacket[]>(p.id, `SELECT ${CAR} AND (r.ro_number IN (?) OR v.vin IN (?) OR RIGHT(v.vin, 6) IN (?) OR RIGHT(v.vin, 8) IN (?) OR r.id IN (?))`,
      [keys.length ? keys : [''], keys.length ? keys : [''], keys.length ? keys : [''], keys.length ? keys : [''], want.length ? want : [0]])).map(r => car(p, r));
    for (const c of list) byId.set(`${p.id}:${c.id}`, c);
    for (const k of keys) {
      const v = (c: Car) => String(c.vin ?? '').toUpperCase();
      /* The number itself wins over a VIN that happens to end the same way. */
      const exact = list.filter(c => c.roNumber.toUpperCase() === k);
      const hit = exact.length ? exact : list.filter(c => v(c) && (v(c) === k || (k.length >= 6 && [v(c).slice(-6), v(c).slice(-8)].includes(k))));
      if (hit.length) byText.set(k, [...(byText.get(k) ?? []), ...hit]);
    }
  }
  return { byText, byId };
}

/* ----------------------------------------------------------------- check */

export interface RowIn {
  placeId?: number | null; place?: string | null; roId?: number | null; car?: string | null; amountCents?: number; note?: string | null;
  vendor?: string; billNo?: string; billDate?: string; dueDate?: string | null; kind?: string; partIds?: number[] | null;
  method?: string; payer?: string; reference?: string | null; receivedAt?: string;
}
export interface PartChoice { id: number; what: string; vendor: string | null; cents: number; typed: boolean }
export interface RowOut {
  state: 'ok' | 'look' | 'stop'; messages: string[]; placeId: number | null; place: string | null;
  car: ReturnType<typeof shownCar> | null; choices: Array<ReturnType<typeof shownCar>>;
  newVendor?: boolean; parts?: PartChoice[]; partIds?: number[]; beforeCents?: number; afterCents?: number; closed?: boolean;
}
interface Ready { row: RowIn; out: RowOut; place: Place; ro: Car | null; vendorId: number | null; kind: BillKind; billDate: string; dueDate: string | null; bill: number | null }

interface Unbilled { id: number; ro_id: number; what: string; vendor_id: number | null; vendor: string | null; no: string | null; cents: number; typed: boolean; here: boolean }

async function lookAt(ctx: Ctx, what: What, rows: RowIn[], askedPlace: unknown): Promise<Ready[]> {
  if (!Array.isArray(rows) || !rows.length) throw new AccountingError('Nothing to save.');
  if (rows.length > MAX_ROWS) throw new AccountingError(`That is ${rows.length} rows. The most at one time is ${MAX_ROWS}. Save them in parts.`);
  const { places } = await placesOf(ctx);
  const mine = pickPlaces(places, askedPlace, p => what === 'bills' ? p.enterBills : p.recordPayments);
  if (!mine.length) throw new AccountingError('Not permitted', 403);

  const cars = await carsByText(mine, rows.map(r => r.roId ? '' : String(r.car ?? '')),
    rows.filter(r => r.roId && r.placeId).map(r => ({ placeId: Number(r.placeId), roId: Number(r.roId) })));

  const list: Ready[] = rows.map(row => {
    const out: RowOut = { state: 'ok', messages: [], placeId: null, place: null, car: null, choices: [] };
    const stop = (m: string) => { out.state = 'stop'; out.messages.push(m); };
    /* Which location the row says, if it says one. */
    let place: Place | null = null;
    if (row.placeId) { place = mine.find(p => p.id === Number(row.placeId)) ?? null; if (!place) stop('You cannot save to that location.'); }
    else if (cut(row.place, 160)) {
      place = mine.find(p => low(p.name) === low(row.place)) ?? null;
      if (!place) stop(`There is no location called “${cut(row.place, 60)}” that you can save to.`);
    } else if (mine.length === 1) place = mine[0];

    let ro: Car | null = null;
    if (row.roId) {
      ro = place ? cars.byId.get(`${place.id}:${Number(row.roId)}`) ?? null : null;
      if (!ro && out.state !== 'stop') stop('That car is no longer at this location, or its file was voided.');
    } else if (cut(row.car, 60)) {
      const key = cut(row.car, 60).toUpperCase();
      const hits = (cars.byText.get(key) ?? []).filter(c => !place || c.placeId === place.id);
      if (hits.length === 1) { ro = hits[0]; place = mine.find(p => p.id === ro!.placeId)!; }
      else if (hits.length) {
        out.choices = hits.map(c => shownCar(c, mine.find(p => p.id === c.placeId)!));
        stop(`${hits.length} cars match “${cut(row.car, 60)}”. Pick one.`);
      } else if (out.state !== 'stop') stop(`No car found for “${cut(row.car, 60)}”${place ? ` at ${place.name}` : ''}.`);
    }
    if (ro && place) out.car = shownCar(ro, place);
    if (place) { out.placeId = place.id; out.place = place.name; }

    const cents = Math.round(Number(row.amountCents));
    if (!Number.isFinite(cents) || cents === 0) stop('An amount is required.');
    else if (Math.abs(cents) > 99_999_999) stop('That amount is too large.');
    row.amountCents = cents;
    const kind = (BILL_KINDS as readonly string[]).includes(String(row.kind)) ? row.kind as BillKind : 'parts';
    if (ro?.closed) out.closed = true;
    if (!place && out.state !== 'stop') stop(what === 'bills' && kind === 'other' ? 'Pick the location this bill is for.' : what === 'bills' ? 'Pick the car, or set the type to Other for a bill that is not for a car.' : 'Pick the car this payment is for.');
    return { row, out, place: place!, ro, vendorId: null, kind, billDate: cut(row.billDate, 10), dueDate: cut(row.dueDate, 10) || null, bill: null };
  });

  if (what === 'bills') await lookAtBills(list, mine); else await lookAtPayments(list);
  for (const x of list) if (x.out.state === 'ok' && x.out.messages.length) x.out.state = 'look';
  return list;
}

async function lookAtBills(list: Ready[], mine: Place[]): Promise<void> {
  for (const p of mine) {
    const here = list.filter(x => x.place?.id === p.id);
    if (!here.length) continue;
    const vendors = await tq<RowDataPacket[]>(p.id, 'SELECT id, name FROM vendors WHERE deleted_at IS NULL ORDER BY active DESC, id');
    const vendorOf = (n: unknown) => vendors.find(v => low(v.name) === low(n));
    const nos = [...new Set(here.map(x => cut(x.row.billNo, 48)).filter(Boolean))];
    const old = nos.length ? await tq<RowDataPacket[]>(p.id, `
      SELECT b.id, b.vendor_id, UPPER(b.bill_no) AS no, b.bill_date, b.paid_on, l.ro_id, r.ro_number,
             (SELECT SUM(z.amount_cents) FROM vendor_bill_lines z WHERE z.bill_id = b.id) AS total
        FROM vendor_bills b JOIN vendor_bill_lines l ON l.bill_id = b.id LEFT JOIN repair_orders r ON r.id = l.ro_id
       WHERE b.voided_at IS NULL AND b.bill_no IN (?)`, [nos]) : [];

    const ros = [...new Set(here.filter(x => x.ro).map(x => x.ro!.id))];
    const parts: Unbilled[] = ros.length ? (await tq<RowDataPacket[]>(p.id, `
      SELECT p.id, p.ro_id, p.description, p.vendor_id, v.name AS vendor, p.invoice_no, p.state,
             IF(p.cost_cents > 0, p.cost_cents, p.price_cents) * p.qty AS cents, p.cost_cents > 0 AS typed
        FROM parts_lines p LEFT JOIN vendors v ON v.id = p.vendor_id
       WHERE p.ro_id IN (?) AND p.bill_line_id IS NULL AND p.state <> 'not_needed' ORDER BY p.line_no, p.id`, [ros]))
      .map(r => ({ id: Number(r.id), ro_id: Number(r.ro_id), what: String(r.description), vendor_id: r.vendor_id ? Number(r.vendor_id) : null, vendor: r.vendor ?? null,
        no: r.invoice_no ?? null, cents: Number(r.cents), typed: Number(r.typed) === 1, here: ['received', 'partial'].includes(String(r.state)) })) : [];
    const subs: Unbilled[] = ros.length ? (await tq<RowDataPacket[]>(p.id,
      'SELECT id, ro_id, service, vendor, cost_cents, state FROM sublets WHERE ro_id IN (?) AND bill_line_id IS NULL ORDER BY id', [ros]))
      .map(r => ({ id: Number(r.id), ro_id: Number(r.ro_id), what: String(r.service), vendor_id: null, vendor: r.vendor ?? null,
        no: null, cents: Number(r.cost_cents), typed: Number(r.cost_cents) > 0, here: true })) : [];
    const taken = { parts: new Set<number>(), sublet: new Set<number>() };
    const running = new Map<string, number>();
    const seen = new Map<string, Ready>();

    /* A row where somebody picked the parts goes first, so a guess never takes them. */
    for (const x of here) for (const id of Array.isArray(x.row.partIds) && x.kind !== 'other' ? x.row.partIds : []) taken[x.kind as 'parts'].add(Number(id));

    const usedByHand = new Set<string>();
    for (const x of here) {
      const { row, out } = x, stop = (m: string) => { out.state = 'stop'; out.messages.push(m); };
      const name = cut(row.vendor, 160), no = cut(row.billNo, 48);
      if (!name) stop('A vendor is required.');
      else {
        const v = vendorOf(name);
        if (v) x.vendorId = Number(v.id);
        else { out.newVendor = true; out.messages.push(`${name} is not on the vendor list at ${p.name}. Saving adds it.`); }
      }
      if (!no) stop('A bill number is required.');
      if (!isDay(x.billDate)) stop('A bill date is required.'); else if (isFuture(x.billDate)) out.messages.push('The bill date is in the future.');
      if (x.dueDate && !isDay(x.dueDate)) stop('The due date is not a date.');
      if (!x.ro && x.kind !== 'other') stop('Pick the car, or set the type to Other for a bill that is not for a car.');

      /* The same bill, already in or higher up in this list. */
      const mineOld = x.vendorId ? old.filter(o => Number(o.vendor_id) === x.vendorId && String(o.no) === no.toUpperCase()) : [];
      if (mineOld.length) {
        x.bill = Number(mineOld[0].id);
        const same = mineOld.find(o => Number(o.ro_id ?? 0) === (x.ro?.id ?? 0));
        const was = `${usd(Number(mineOld[0].total))}, dated ${day(mineOld[0].bill_date)}`;
        if (same) stop(`Bill ${no} from ${name} is already in${x.ro ? ` for RO ${x.ro.roNumber}` : ''} (${was}).`);
        else if (mineOld[0].paid_on) stop(`Bill ${no} from ${name} is already in and marked paid (${was}). Mark it unpaid first to add a car to it.`);
        else out.messages.push(`Bill ${no} from ${name} is already in (${was}). This adds another car to it.`);
      }
      const key = `${low(name)}|${no.toUpperCase()}`, first = seen.get(key);
      if (first && no) {
        /* A due date on one row is the due date of the bill. */
        if (first.dueDate && !x.dueDate) x.dueDate = first.dueDate; else if (x.dueDate && !first.dueDate) first.dueDate = x.dueDate;
        if (first.billDate !== x.billDate || first.dueDate !== x.dueDate) stop(`Bill ${no} has two different dates in this list.`);
        if (here.some(y => y !== x && here.indexOf(y) < here.indexOf(x) && low(y.row.vendor) === low(name) && cut(y.row.billNo, 48).toUpperCase() === no.toUpperCase()
          && (y.ro?.id ?? 0) === (x.ro?.id ?? 0))) out.messages.push('This bill is in the list more than once for the same car. Both amounts will be added.');
      } else if (no) seen.set(key, x);

      if (!x.ro || x.kind === 'other') continue;
      /* Which parts, or which sublet, the bill is for. */
      const kind = x.kind as 'parts' | 'sublet';
      const pool = (kind === 'parts' ? parts : subs).filter(u => u.ro_id === x.ro!.id);
      let ids: number[];
      if (Array.isArray(row.partIds)) {
        ids = [...new Set(row.partIds.map(Number))];
        if (ids.some(id => !pool.some(u => u.id === id))) stop('One of the parts picked is already on another bill, or is gone. Pick them again.');
        if (ids.some(id => usedByHand.has(`${kind}:${id}`))) stop('One of the parts picked is also picked on another row.');
        ids.forEach(id => usedByHand.add(`${kind}:${id}`));
      } else if ((row.amountCents ?? 0) <= 0) ids = [];
      else {
        const free = pool.filter(u => !taken[kind].has(u.id));
        const numbered = free.filter(u => u.no && low(u.no) === low(no) && (!u.vendor_id || u.vendor_id === x.vendorId));
        const theirs = free.filter(u => kind === 'parts' ? x.vendorId !== null && u.vendor_id === x.vendorId && !u.no : low(u.vendor) === low(name));
        const arrived = theirs.filter(u => u.here);
        ids = (numbered.length ? numbered : arrived.length ? arrived : theirs).map(u => u.id);
        ids.forEach(id => taken[kind].add(id));
        const left = free.filter(u => u.cents > 0);
        if (!ids.length && left.length) out.messages.push(`Pick which ${kind === 'parts' ? 'parts' : 'sublet work'} this bill is for. Until you do, it is added on top of ${usd(left.reduce((s, u) => s + u.cents, 0))} already counted on the car.`);
      }
      out.parts = pool.map(u => ({ id: u.id, what: u.what, vendor: u.vendor, cents: u.cents, typed: u.typed }));
      out.partIds = ids;
      const rk = `${x.ro.id}:${kind}`, before = running.get(rk) ?? (kind === 'parts' ? x.ro.partsCents : x.ro.subletCents);
      const after = before - pool.filter(u => ids.includes(u.id)).reduce((s, u) => s + u.cents, 0) + (row.amountCents ?? 0);
      running.set(rk, after);
      out.beforeCents = before; out.afterCents = after;
      if (x.ro.closed) out.messages.push('This file is closed. Its profit and sales pay will be worked out again.');
    }
  }
}

async function lookAtPayments(list: Ready[]): Promise<void> {
  const owed = new Map<string, number>(), seen = new Set<string>();
  const old = new Map<string, RowDataPacket>();
  for (const pid of new Set(list.filter(x => x.ro).map(x => x.place.id))) {
    const ros = [...new Set(list.filter(x => x.ro && x.place.id === pid).map(x => x.ro!.id))];
    for (const o of await tq<RowDataPacket[]>(pid, `SELECT ro_id, method, reference, amount_cents, received_at FROM ro_payments
      WHERE ro_id IN (?) AND voided_at IS NULL AND reference IS NOT NULL AND reference <> ''`, [ros])) old.set(`${pid}:${o.ro_id}:${o.method}:${low(o.reference)}`, o);
  }
  for (const x of list) {
    const { row, out } = x, stop = (m: string) => { out.state = 'stop'; out.messages.push(m); };
    if (!x.ro) { if (out.state !== 'stop') stop('Pick the car this payment is for.'); continue; }
    row.method = low(row.method); row.payer = row.payer === 'insurer' ? 'insurer' : 'customer';
    row.reference = cut(row.reference, 64) || null; row.receivedAt = cut(row.receivedAt, 10);
    if ((row.amountCents ?? 0) !== 0) {
      const bad = checkPayment({ amountCents: row.amountCents, method: row.method as Method, reference: row.reference, receivedAt: row.receivedAt });
      if (bad) stop(bad);
    }
    if (row.receivedAt && !isDay(row.receivedAt)) stop('The received date is not a date.'); else if (row.receivedAt && isFuture(row.receivedAt)) out.messages.push('The received date is in the future.');
    if (row.reference && (METHODS as readonly string[]).includes(row.method)) {
      const k = `${x.place.id}:${x.ro.id}:${row.method}:${low(row.reference)}`, o = old.get(k);
      const label = `${METHOD_LABEL[row.method as Method]} ${row.reference}`;
      if (o) stop(`${label} is already on RO ${x.ro.roNumber}, ${usd(Number(o.amount_cents))} on ${day(o.received_at)}.`);
      else if (seen.has(k)) stop(`${label} is in this list twice for RO ${x.ro.roNumber}. Put the whole amount on one row.`);
      seen.add(k);
    }
    const rk = `${x.place.id}:${x.ro.id}`, before = owed.get(rk) ?? x.ro.approvalCents - x.ro.paidCents, after = before - (row.amountCents ?? 0);
    owed.set(rk, after);
    out.beforeCents = before; out.afterCents = after;
    if (after < 0) out.messages.push(before <= 0 ? 'Nothing is owed on this car.' : `This is ${usd(-after)} more than is owed on this car.`);
  }
}

export async function checkRows(ctx: Ctx, what: What, rows: RowIn[], place: unknown): Promise<{ rows: RowOut[]; totalCents: number; stopped: number }> {
  const list = await lookAt(ctx, what, rows, place);
  return { rows: list.map(x => x.out), totalCents: list.reduce((s, x) => s + (Number(x.row.amountCents) || 0), 0), stopped: list.filter(x => x.out.state === 'stop').length };
}

/* ------------------------------------------------------------------ save */

export interface SaveResult { saved: Array<{ placeId: number; place: string; entries: number; totalCents: number; rows: number[] }>; failed: Array<{ placeId: number; place: string; error: string; rows: number[] }>; warnings: string[] }

/**
 * Nothing is written while any row has a problem. Then each location is one
 * transaction, all of its rows or none. `key` is the press of Save: sent twice,
 * it is saved once.
 */
export async function saveRows(ctx: Ctx, actor: Actor, what: What, rows: RowIn[], place: unknown, key: string,
  onError: (e: unknown) => void): Promise<SaveResult | { check: Awaited<ReturnType<typeof checkRows>> }> {
  if (!/^[A-Za-z0-9-]{8,40}$/.test(key)) throw new AccountingError('Reload the page and try again.');
  /* A press whose answer was lost: say what it did, before the check calls its own rows duplicates. */
  const { places } = await placesOf(ctx);
  const askPlaces = pickPlaces(places, place, p => what === 'bills' ? p.enterBills : p.recordPayments);
  const done = new Map<number, RowDataPacket>();
  for (const p of askPlaces) {
    const b = await tqOne<RowDataPacket>(p.id, 'SELECT entries, total_cents FROM accounting_batches WHERE batch_key = ? AND user_id = ?', [key, ctx.user.id]);
    if (b) done.set(p.id, b);
  }
  if (done.size && [...done.values()].reduce((s, b) => s + Number(b.entries), 0) === rows.length) {
    return { saved: askPlaces.filter(p => done.has(p.id)).map(p => ({ placeId: p.id, place: p.name, entries: Number(done.get(p.id)!.entries),
      totalCents: Number(done.get(p.id)!.total_cents), rows: [] })), failed: [], warnings: [] };
  }

  const list = await lookAt(ctx, what, rows, place);
  if (list.some(x => x.out.state === 'stop')) {
    return { check: { rows: list.map(x => x.out), totalCents: 0, stopped: list.filter(x => x.out.state === 'stop').length } };
  }
  const result: SaveResult = { saved: [], failed: [], warnings: [] };
  for (const pid of new Set(list.map(x => x.place.id))) {
    const here = list.filter(x => x.place.id === pid), p = here[0].place, nums = here.map(x => list.indexOf(x));
    const total = here.reduce((s, x) => s + x.row.amountCents!, 0);
    try {
      await withTenantTx(pid, async c => {
        await c.query('INSERT INTO accounting_batches (batch_key, what, entries, total_cents, user_id, user_name) VALUES (?, ?, ?, ?, ?, ?)',
          [key, what, here.length, total, ctx.user.id, ctx.user.name]);
        /* The files are held so nobody moves or voids one half way through. */
        const ros = [...new Set(here.filter(x => x.ro).map(x => x.ro!.id))];
        if (ros.length) {
          const [live] = await c.query<RowDataPacket[]>('SELECT id FROM repair_orders WHERE id IN (?) AND voided_at IS NULL AND moved_to_company_id IS NULL FOR UPDATE', [ros]);
          if (live.length !== ros.length) throw new AccountingError('One of these files was just voided or moved. Check the rows again.', 409);
        }
        if (what === 'bills') await writeBills(c, here, actor); else await writePayments(c, here, actor);
      });
    } catch (e) {
      const dup = (e as { code?: string }).code === 'ER_DUP_ENTRY';
      if (!(e instanceof AccountingError) && !dup) onError(e);
      result.failed.push({ placeId: pid, place: p.name, rows: nums,
        error: e instanceof AccountingError ? e.message : dup ? 'Somebody just saved one of these. Check the rows again.' : 'It could not be saved.' });
      continue;
    }
    result.saved.push({ placeId: pid, place: p.name, entries: here.length, totalCents: total, rows: nums });
    /* The entries are in. The file's own figures follow, each on its own. */
    for (const ro of new Map(here.filter(x => x.ro).map(x => [x.ro!.id, x.ro!])).values()) {
      try {
        if (what === 'bills') await settleCosts(pid, ro.id, `vendor bill entered by ${ctx.user.name}`, ctx.user.id); else await recount(pid, ro.id);
      } catch (e) { onError(e); result.warnings.push(`RO ${ro.roNumber}: the entry is saved, but the file's totals did not update.`); }
    }
  }
  return result;
}

type Conn = Parameters<Parameters<typeof withTenantTx>[1]>[0];

async function writeBills(c: Conn, list: Ready[], actor: Actor): Promise<void> {
  const vendors = new Map<string, number>(), bills = new Map<string, number>();
  for (const x of list) {
    const name = cut(x.row.vendor, 160), no = cut(x.row.billNo, 48);
    let vendorId = x.vendorId ?? vendors.get(low(name)) ?? null;
    if (!vendorId) {
      const [v] = await c.query<ResultSetHeader>('INSERT INTO vendors (name, kind) VALUES (?, ?)', [name, x.kind === 'sublet' ? 'Sublet' : null]);
      vendorId = v.insertId;
      vendors.set(low(name), vendorId);
    }
    const bk = `${vendorId}|${no.toUpperCase()}`;
    let billId = x.bill ?? bills.get(bk) ?? null;
    if (!billId) {
      const [b] = await c.query<ResultSetHeader>(`INSERT INTO vendor_bills (vendor_id, bill_no, bill_date, due_date, created_by, created_by_name) VALUES (?, ?, ?, ?, ?, ?)`,
        [vendorId, no, x.billDate, x.dueDate, actor.user.id, actor.user.name]);
      billId = b.insertId;
    }
    bills.set(bk, billId);
    const [l] = await c.query<ResultSetHeader>('INSERT INTO vendor_bill_lines (bill_id, ro_id, kind, amount_cents, note) VALUES (?, ?, ?, ?, ?)',
      [billId, x.ro?.id ?? null, x.kind, x.row.amountCents, cut(x.row.note, 255) || null]);
    const ids = x.out.partIds ?? [];
    if (ids.length) {
      const [u] = await c.query<ResultSetHeader>(x.kind === 'parts'
        ? `UPDATE parts_lines SET bill_line_id = ?, invoice_no = COALESCE(NULLIF(invoice_no, ''), ?) WHERE id IN (?) AND ro_id = ? AND bill_line_id IS NULL`
        : 'UPDATE sublets SET bill_line_id = ? WHERE id IN (?) AND ro_id = ? AND bill_line_id IS NULL',
      x.kind === 'parts' ? [l.insertId, no, ids, x.ro!.id] : [l.insertId, ids, x.ro!.id]);
      if (u.affectedRows !== ids.length) throw new AccountingError('Somebody just changed the parts on one of these cars. Check the rows again.', 409);
    }
    await auditIn(c, actor, { entity: 'vendor_bill', entityId: billId, roId: x.ro?.id ?? null, action: 'bill_entered', area: 'Money', sensitive: true,
      label: `Bill ${no} from ${name} — ${usd(x.row.amountCents!)}${x.ro ? ` on RO ${x.ro.roNumber}` : ''}`,
      detail: { kind: x.kind, billDate: x.billDate, dueDate: x.dueDate, parts: ids } });
  }
}

async function writePayments(c: Conn, list: Ready[], actor: Actor): Promise<void> {
  for (const { row, ro } of list) {
    const [r] = await c.query<ResultSetHeader>(`INSERT INTO ro_payments
        (ro_id, amount_cents, method, payer, reference, note, received_at, recorded_by, recorded_by_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [ro!.id, row.amountCents, row.method, row.payer, row.reference, cut(row.note, 255) || null, row.receivedAt, actor.user.id, actor.user.name]);
    await auditIn(c, actor, { entity: 'payment', entityId: r.insertId, roId: ro!.id, action: 'recorded', area: 'Money', sensitive: true,
      label: `${usd(row.amountCents!)} ${METHOD_LABEL[row.method as Method].toLowerCase()} from the ${row.payer} on RO ${ro!.roNumber}` + (row.reference ? ` — ${row.reference}` : ''),
      detail: { amountCents: row.amountCents, method: row.method, payer: row.payer, reference: row.reference, receivedAt: row.receivedAt, bulk: true } });
  }
}

/* ------------------------------------------------------------ what is in */

export interface ListAsk { q?: string; state?: string; from?: string; to?: string }
const PAGE = 200;

export async function listBills(places: Place[], a: ListAsk) {
  const out: Array<Record<string, unknown>> = [];
  let count = 0, totalCents = 0;
  for (const p of places) {
    /* A line on a file that moved away belongs to the other location now. */
    const live = 'NOT EXISTS (SELECT 1 FROM repair_orders m WHERE m.id = l.ro_id AND m.moved_to_company_id IS NOT NULL)';
    const where = [a.state === 'void' ? 'b.voided_at IS NOT NULL' : 'b.voided_at IS NULL'], v: unknown[] = [];
    if (a.state === 'unpaid') where.push('b.paid_on IS NULL');
    if (a.state === 'paid') where.push('b.paid_on IS NOT NULL');
    if (a.from && isDay(a.from)) { where.push('b.bill_date >= ?'); v.push(a.from); }
    if (a.to && isDay(a.to)) { where.push('b.bill_date <= ?'); v.push(a.to); }
    const q = cut(a.q, 80);
    if (q) {
      where.push(`(b.bill_no LIKE ? OR n.name LIKE ? OR b.paid_reference LIKE ? OR EXISTS (SELECT 1 FROM vendor_bill_lines x JOIN repair_orders r ON r.id = x.ro_id
        LEFT JOIN vehicles h ON h.id = r.vehicle_id LEFT JOIN clients k ON k.id = r.client_id
        WHERE x.bill_id = b.id AND (r.ro_number LIKE ? OR h.vin LIKE ? OR k.name LIKE ?)))`);
      v.push(...Array(6).fill(like(q)));
    }
    const base = `FROM vendor_bills b JOIN vendors n ON n.id = b.vendor_id JOIN vendor_bill_lines l ON l.bill_id = b.id AND ${live} WHERE ${where.join(' AND ')}`;
    const [t] = await tq<RowDataPacket[]>(p.id, `SELECT COUNT(DISTINCT b.id) AS n, COALESCE(SUM(l.amount_cents), 0) AS s ${base}`, v);
    count += Number(t.n); totalCents += Number(t.s);
    const rows = await tq<RowDataPacket[]>(p.id, `SELECT b.id, b.bill_no, b.bill_date, b.due_date, b.paid_on, b.paid_method, b.paid_reference, b.created_by_name, b.voided_at, b.void_reason,
      n.name AS vendor, SUM(l.amount_cents) AS total ${base} GROUP BY b.id ORDER BY b.bill_date DESC, b.id DESC LIMIT ${PAGE}`, v);
    const lines = rows.length ? await tq<RowDataPacket[]>(p.id, `SELECT l.bill_id, l.ro_id, l.kind, l.amount_cents, l.note, r.ro_number, CONCAT_WS(' ', h.year, h.make, h.model) AS vehicle
      FROM vendor_bill_lines l LEFT JOIN repair_orders r ON r.id = l.ro_id LEFT JOIN vehicles h ON h.id = r.vehicle_id WHERE l.bill_id IN (?) AND ${live} ORDER BY l.id`, [rows.map(r => r.id)]) : [];
    for (const r of rows) out.push({ placeId: p.id, place: p.name, id: Number(r.id), vendor: r.vendor, billNo: r.bill_no, billDate: day(r.bill_date), dueDate: day(r.due_date),
      totalCents: Number(r.total), paidOn: day(r.paid_on), paidMethod: r.paid_method, paidReference: r.paid_reference, by: r.created_by_name,
      voided: !!r.voided_at, voidReason: r.void_reason, canChange: p.enterBills,
      lines: lines.filter(l => Number(l.bill_id) === Number(r.id)).map(l => ({ roId: l.ro_id ? Number(l.ro_id) : null, roNumber: l.ro_number, vehicle: String(l.vehicle ?? ''),
        kind: KIND_LABEL[l.kind as BillKind] ?? l.kind, amountCents: Number(l.amount_cents), note: l.note })) });
  }
  out.sort((x, y) => String(y.billDate).localeCompare(String(x.billDate)));
  return { rows: out.slice(0, PAGE), count, totalCents };
}

export async function listPayments(places: Place[], a: ListAsk) {
  const out: Array<Record<string, unknown>> = [];
  let count = 0, totalCents = 0;
  for (const p of places) {
    const where = [a.state === 'void' ? 'y.voided_at IS NOT NULL' : 'y.voided_at IS NULL', 'r.moved_to_company_id IS NULL'], v: unknown[] = [];
    if (a.from && isDay(a.from)) { where.push('y.received_at >= ?'); v.push(a.from); }
    if (a.to && isDay(a.to)) { where.push('y.received_at <= ?'); v.push(a.to); }
    const q = cut(a.q, 80);
    if (q) { where.push('(r.ro_number LIKE ? OR h.vin LIKE ? OR k.name LIKE ? OR y.reference LIKE ?)'); v.push(...Array(4).fill(like(q))); }
    const base = `FROM ro_payments y JOIN repair_orders r ON r.id = y.ro_id LEFT JOIN vehicles h ON h.id = r.vehicle_id LEFT JOIN clients k ON k.id = r.client_id WHERE ${where.join(' AND ')}`;
    const [t] = await tq<RowDataPacket[]>(p.id, `SELECT COUNT(*) AS n, COALESCE(SUM(y.amount_cents), 0) AS s ${base}`, v);
    count += Number(t.n); totalCents += Number(t.s);
    for (const r of await tq<RowDataPacket[]>(p.id, `SELECT y.id, y.amount_cents, y.method, y.payer, y.reference, y.note, y.received_at, y.recorded_by_name, y.voided_at, y.void_reason,
      r.id AS ro_id, r.ro_number, k.name AS customer, CONCAT_WS(' ', h.year, h.make, h.model) AS vehicle ${base} ORDER BY y.received_at DESC, y.id DESC LIMIT ${PAGE}`, v)) {
      out.push({ placeId: p.id, place: p.name, id: Number(r.id), roId: Number(r.ro_id), roNumber: r.ro_number, vehicle: String(r.vehicle ?? ''), customer: r.customer,
        amountCents: Number(r.amount_cents), method: METHOD_LABEL[r.method as Method], payer: r.payer, reference: r.reference, note: r.note, receivedAt: day(r.received_at),
        by: r.recorded_by_name, voided: !!r.voided_at, voidReason: r.void_reason, canChange: p.editPayments });
    }
  }
  out.sort((x, y) => String(y.receivedAt).localeCompare(String(x.receivedAt)));
  return { rows: out.slice(0, PAGE), count, totalCents };
}

/** Mark bills paid, or with no date, not paid. */
export async function payBills(places: Place[], items: Array<{ placeId: number; id: number }>, b: { paidOn?: string | null; method?: string; reference?: string }, actor: Actor): Promise<number> {
  const on = b.paidOn ? cut(b.paidOn, 10) : null;
  if (on && !isDay(on)) throw new AccountingError('The paid date is not a date.');
  if (on && !(PAID_BY as readonly string[]).includes(String(b.method))) throw new AccountingError('Pick how it was paid.');
  const ref = on ? cut(b.reference, 64) || null : null;
  if (on && b.method === 'check' && !ref) throw new AccountingError('A check number is required.');
  const by = new Map<Place, number[]>();
  for (const i of (Array.isArray(items) ? items : []).slice(0, 1000)) {
    const p = places.find(x => x.id === Number(i.placeId) && x.enterBills);
    if (!p) throw new AccountingError('You cannot change bills at one of these locations.', 403);
    by.set(p, [...(by.get(p) ?? []), Number(i.id)]);
  }
  if (!by.size) throw new AccountingError('Pick at least one bill.');
  let n = 0;
  for (const [p, ids] of by) {
    await withTenantTx(p.id, async c => {
      const [list] = await c.query<RowDataPacket[]>(`SELECT b.id, b.bill_no, v.name FROM vendor_bills b JOIN vendors v ON v.id = b.vendor_id
        WHERE b.id IN (?) AND b.voided_at IS NULL AND b.paid_on IS ${on ? '' : 'NOT '}NULL FOR UPDATE`, [ids]);
      for (const r of list) {
        await c.query('UPDATE vendor_bills SET paid_on = ?, paid_method = ?, paid_reference = ?, paid_by = ? WHERE id = ?', [on, on ? b.method : null, ref, on ? actor.user.id : null, r.id]);
        await auditIn(c, actor, { entity: 'vendor_bill', entityId: Number(r.id), action: on ? 'bill_paid' : 'bill_unpaid', area: 'Money', sensitive: true,
          label: `Bill ${r.bill_no} from ${r.name} marked ${on ? `paid ${on}` : 'not paid'}${ref ? ` — ${ref}` : ''}` });
        n++;
      }
    });
  }
  return n;
}

export async function voidBill(place: Place, id: number, reason: string, actor: Actor): Promise<void> {
  if (!place.enterBills) throw new AccountingError('Not permitted', 403);
  const why = cut(reason, 190);
  if (!why) throw new AccountingError('Say why it is being voided.');
  const ros = await withTenantTx(place.id, async c => {
    const [[b]] = await c.query<RowDataPacket[]>('SELECT b.id, b.bill_no, b.voided_at, v.name FROM vendor_bills b JOIN vendors v ON v.id = b.vendor_id WHERE b.id = ? FOR UPDATE', [id]);
    if (!b) throw new AccountingError('No such bill.', 404);
    if (b.voided_at) throw new AccountingError('That bill is already void.');
    const [lines] = await c.query<RowDataPacket[]>('SELECT id, ro_id, amount_cents FROM vendor_bill_lines WHERE bill_id = ?', [id]);
    const ids = lines.map(l => Number(l.id));
    await c.query('UPDATE vendor_bills SET voided_at = NOW(), voided_by = ?, void_reason = ? WHERE id = ?', [actor.user.id, why, id]);
    await c.query('UPDATE parts_lines SET invoice_no = IF(UPPER(invoice_no) = UPPER(?), NULL, invoice_no), bill_line_id = NULL WHERE bill_line_id IN (?)', [b.bill_no, ids]);
    await c.query('UPDATE sublets SET bill_line_id = NULL WHERE bill_line_id IN (?)', [ids]);
    await auditIn(c, actor, { entity: 'vendor_bill', entityId: id, action: 'void', area: 'Money', sensitive: true, note: why,
      label: `Bill ${b.bill_no} from ${b.name} voided — ${usd(lines.reduce((s, l) => s + Number(l.amount_cents), 0))}` });
    return [...new Set(lines.map(l => Number(l.ro_id)).filter(Boolean))];
  });
  for (const ro of ros) await settleCosts(place.id, ro, `vendor bill voided by ${actor.user.name}`, actor.user.id);
}

/** The bills on one file, for the drawer. */
export async function billsForRo(companyId: number, roId: number) {
  return (await tq<RowDataPacket[]>(companyId, `SELECT b.id, b.bill_no, b.bill_date, b.paid_on, v.name AS vendor, l.kind, l.amount_cents, l.note,
      (SELECT COUNT(*) FROM parts_lines p WHERE p.bill_line_id = l.id) AS parts
      FROM vendor_bill_lines l JOIN vendor_bills b ON b.id = l.bill_id JOIN vendors v ON v.id = b.vendor_id
     WHERE l.ro_id = ? AND b.voided_at IS NULL ORDER BY b.bill_date, l.id`, [roId]))
    .map(r => ({ id: Number(r.id), billNo: r.bill_no, billDate: day(r.bill_date), paidOn: day(r.paid_on), vendor: r.vendor, kind: KIND_LABEL[r.kind as BillKind] ?? r.kind,
      amountCents: Number(r.amount_cents), note: r.note, parts: Number(r.parts) }));
}

export async function vendorNames(places: Place[]): Promise<string[]> {
  const all = await Promise.all(places.map(p => tq<RowDataPacket[]>(p.id, 'SELECT name FROM vendors WHERE deleted_at IS NULL AND active = 1 ORDER BY name')));
  const seen = new Map<string, string>();
  for (const v of all.flat()) if (!seen.has(low(v.name))) seen.set(low(v.name), String(v.name));
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}
