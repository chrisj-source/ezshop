/**
 * Where an appointment happens: at the shop, or at the customer's address when
 * the shop collects the car, takes it back, or goes to look at it. Built
 * 2 Jan 2027, a0.8.57. The customer's messages give the address that matches.
 */
import { RowDataPacket } from 'mysql2/promise';
import { tqOne } from '../db/tenant';

/** Booked either way. A vehicle return is always at the customer's. */
const EITHER = ['drop', 'pickup', 'estimate'];

export const atTheirs = (kind: string, atCustomer: unknown): boolean => kind === 'return' || (EITHER.includes(kind) && Number(atCustomer) === 1);

/** What the customer and the staff call it. */
export function apptWord(kind: string, atCustomer: unknown): string {
  if (kind === 'drop') return atTheirs(kind, atCustomer) ? 'vehicle pick up' : 'drop off';
  if (kind === 'pickup') return atTheirs(kind, atCustomer) ? 'vehicle return' : 'pick up';
  return kind === 'return' ? 'vehicle return' : kind;
}

/** For the history of a lead or a file. */
export function placeNote(kind: string, atCustomer: unknown): string {
  if (kind === 'return' || !atTheirs(kind, atCustomer)) return '';
  return kind === 'drop' ? ' We pick it up from the customer.' : kind === 'pickup' ? ' We take it to the customer.' : ' At the customer\u2019s address.';
}

const line = (t: string, state: string) => `IF(COALESCE(TRIM(${t}.address), '') = '', NULL,
  CONCAT_WS(', ', TRIM(${t}.address), NULLIF(TRIM(${t}.city), ''), NULLIF(CONCAT_WS(' ', NULLIF(TRIM(${t}.${state}), ''), NULLIF(TRIM(${t}.zip), '')), '')))`;
/** The customer's own address. `c` is the file's client and `l` the lead. */
export const CLIENT_ADDRESS = line('c', 'state'), LEAD_ADDRESS = line('l', 'addr_state');
export const ON_FILE = `COALESCE(${CLIENT_ADDRESS}, ${LEAD_ADDRESS})`;

const same = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '');

/** `file` is the address on the lead or file now, which is used when atAddress is null. */
export interface Place { atCustomer: 0 | 1; atAddress: string | null; file: string }

/** Read what a booking screen sent, or say what is missing. */
export async function readPlace(cid: number, kind: string, b: { atCustomer?: unknown; atAddress?: unknown },
  on: { roId?: number | null; leadId?: number | null }): Promise<Place | { error: string; field: string }> {
  if (!atTheirs(kind, b.atCustomer ? 1 : 0)) return { atCustomer: 0, atAddress: null, file: '' };
  const typed = String(b.atAddress ?? '').replace(/\s+/g, ' ').trim();
  if (typed.length > 255) return { error: 'That address is too long.', field: 'atAddress' };
  const r = await tqOne<RowDataPacket>(cid, `SELECT ${ON_FILE} AS addr FROM (SELECT 1) x
    LEFT JOIN repair_orders r ON r.id = ? LEFT JOIN clients c ON c.id = r.client_id LEFT JOIN leads l ON l.id = ?`, [on.roId ?? null, on.leadId ?? null]);
  const file = r?.addr ? String(r.addr) : '';
  if (!typed && !file && kind !== 'return') return { error: 'Type the customer\u2019s address. It goes in their messages.', field: 'atAddress' };
  return { atCustomer: kind === 'return' ? 0 : 1, atAddress: typed && same(typed) !== same(file) ? typed : null, file };
}
