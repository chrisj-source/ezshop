import { RowDataPacket, PoolConnection } from 'mysql2/promise';
import { tq } from '../db/tenant';

/**
 * The end of the road: a total loss or a cancellation, and the fee bill either
 * may carry. Both are flags on the file (lane 00), never statuses.
 *
 * While a fee bill stands, its total IS amount_cents, so payments, paid and
 * close-out work exactly as on any other file. The repair bill is parked in
 * end_prior_amount_cents and put back when the flag is lifted. Fees are never
 * taxed. Every fee is optional; a $0 bill is allowed.
 */

export type EndKind = 'total_loss' | 'cancelled';
export type FeeKey = 'teardown' | 'storage' | 'admin' | 'eval' | 'tow';
export const FEE_KEYS: FeeKey[] = ['teardown', 'storage', 'admin', 'eval', 'tow'];
export const FEE_LABEL: Record<FeeKey, string> = {
  teardown: 'Teardown / disassembly', storage: 'Storage', admin: 'Admin fee',
  eval: 'Estimate / eval fee', tow: 'Tow'
};

export interface Fee { key: FeeKey; label: string; amountCents: number; rateCents: number | null; days: number | null }

const cents = (v: unknown) => Math.max(0, Math.min(100_000_000, Math.round(Number(v) || 0)));

/** From the request. Storage is rate × days, worked out here, never trusted from the browser. */
export function parseFees(raw: unknown): Fee[] {
  const out: Fee[] = [];
  const list = Array.isArray(raw) ? raw as Array<Record<string, unknown>> : [];
  for (const k of FEE_KEYS) {
    const r = list.find(x => x && x.key === k);
    if (!r) continue;
    if (k === 'storage') {
      const rate = cents(r.rateCents), days = Math.max(0, Math.min(3650, Math.round(Number(r.days) || 0)));
      if (rate && days) out.push({ key: k, label: FEE_LABEL[k], amountCents: rate * days, rateCents: rate, days });
    } else {
      const a = cents(r.amountCents);
      if (a) out.push({ key: k, label: FEE_LABEL[k], amountCents: a, rateCents: null, days: null });
    }
  }
  return out;
}

export const feeTotal = (fees: Fee[]) => fees.reduce((t, f) => t + f.amountCents, 0);

export async function feesFor(cid: number, roId: number): Promise<Fee[]> {
  const rows = await tq<RowDataPacket[]>(cid,
    'SELECT fee_key, amount_cents, rate_cents, days FROM ro_end_fees WHERE ro_id = ?', [roId]).catch(() => []);
  return FEE_KEYS.flatMap(k => {
    const r = rows.find(x => x.fee_key === k);
    return r ? [{ key: k, label: FEE_LABEL[k], amountCents: Number(r.amount_cents),
      rateCents: r.rate_cents == null ? null : Number(r.rate_cents), days: r.days == null ? null : Number(r.days) }] : [];
  });
}

/**
 * Replace the fee bill and make it the file's bill. Parks the repair bill the
 * first time only, so editing the fees never overwrites what comes back on lift.
 */
export async function writeFeeBill(c: PoolConnection, roId: number, fees: Fee[], by: string): Promise<number> {
  await c.query('DELETE FROM ro_end_fees WHERE ro_id = ?', [roId]);
  for (const f of fees) {
    await c.query(
      'INSERT INTO ro_end_fees (ro_id, fee_key, amount_cents, rate_cents, days, updated_by) VALUES (?, ?, ?, ?, ?, ?)',
      [roId, f.key, f.amountCents, f.rateCents, f.days, by]);
  }
  const total = feeTotal(fees);
  await c.query(
    `UPDATE repair_orders
        SET end_prior_amount_cents = COALESCE(end_prior_amount_cents, amount_cents), amount_cents = ?
      WHERE id = ?`, [total, roId]);
  return total;
}

/** Drop the fee bill and put the repair bill back. A file that never had one is left alone. */
export async function dropFeeBill(c: PoolConnection, roId: number): Promise<void> {
  await c.query('DELETE FROM ro_end_fees WHERE ro_id = ?', [roId]);
  await c.query(
    `UPDATE repair_orders SET amount_cents = end_prior_amount_cents, end_prior_amount_cents = NULL
      WHERE id = ? AND end_prior_amount_cents IS NOT NULL`, [roId]);
}

export function money(c: number): string {
  return '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function feeLine(fees: Fee[]): string {
  return fees.length
    ? 'Fee bill ' + money(feeTotal(fees)) + ': ' + fees.map(f =>
        f.key === 'storage' ? `storage ${money(f.rateCents!)} × ${f.days} days` : `${f.label.toLowerCase()} ${money(f.amountCents)}`).join(', ') + '.'
    : 'No fees.';
}
