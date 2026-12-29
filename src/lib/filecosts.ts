import { texec, tqOne } from '../db/tenant';
import { RowDataPacket } from 'mysql2/promise';
import { reconcile } from './pay';
import { laborFor, writeProfit } from './profit';

/**
 * What the parts and the sublet work on a file cost the shop.
 *
 * A part or a sublet a vendor bill is for (`bill_line_id`) is left out of the
 * sum and the bill counts instead. A part with no cost typed in stands at its
 * list price until then, so adding the bill beside it would count it twice.
 */
const BILLED = (kind: 'parts' | 'sublet') => `(
  SELECT COALESCE(SUM(l.amount_cents), 0) FROM vendor_bill_lines l JOIN vendor_bills b ON b.id = l.bill_id
   WHERE l.ro_id = r.id AND l.kind = '${kind}' AND b.voided_at IS NULL)`;

export async function recomputeSubletCost(cid: number, roId: number): Promise<void> {
  await texec(cid, `
    UPDATE repair_orders r SET r.sublet_cost_cents = (
      SELECT COALESCE(SUM(s.cost_cents), 0) FROM sublets s WHERE s.ro_id = r.id AND s.bill_line_id IS NULL
    ) + ${BILLED('sublet')} WHERE r.id = ?`, [roId]);
}

/** Keeps the file's parts cost equal to what was actually ordered and billed. */
export async function recomputePartsCost(cid: number, roId: number): Promise<void> {
  await texec(cid, `
    UPDATE repair_orders r SET r.parts_cost_cents = (
      SELECT COALESCE(SUM(IF(p.cost_cents > 0, p.cost_cents, p.price_cents) * p.qty), 0)
      FROM parts_lines p
      WHERE p.ro_id = r.id AND p.state <> 'not_needed' AND p.bill_line_id IS NULL
    ) + ${BILLED('parts')} WHERE r.id = ?`, [roId]);
}

/** After a bill lands on a file or comes off it: the cost, the sales pay, and a closed file's profit. */
export async function settleCosts(cid: number, roId: number, why: string, actorId: number): Promise<void> {
  await recomputePartsCost(cid, roId);
  await recomputeSubletCost(cid, roId);
  await reconcile(cid, roId, why);
  const ro = await tqOne<RowDataPacket>(cid, 'SELECT close_date FROM repair_orders WHERE id = ?', [roId]);
  if (ro?.close_date) await writeProfit(cid, roId, await laborFor(cid, roId), actorId);
}
