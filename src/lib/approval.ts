/**
 * Approval. Importing an estimate or a supplement never approves it: it waits.
 * It is approved when the file is moved out of an estimate or supplement status
 * into work, or by hand on the file. Nothing else writes `approved`.
 */
import { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { isPreApproval } from './pay';

/** Waiting on an answer: before the first approval, or a lane's own supplement stop. */
export function isWaiting(slot: string | null | undefined, groupId: string | null | undefined): boolean {
  return isPreApproval(slot, groupId) || /\.supp\.(needed|sent)$/.test(String(slot ?? ''));
}

const OPEN = "('draft','sent','awaiting')";

/** Has this file been approved for work before? */
export async function alreadyApproved(c: PoolConnection, roId: number): Promise<boolean> {
  const [rows] = await c.query<RowDataPacket[]>(`
    SELECT r.status_slot, s.group_id,
           EXISTS (SELECT 1 FROM ro_triggers t WHERE t.ro_id = r.id AND t.trigger_key = 'approval') AS stamped
    FROM repair_orders r LEFT JOIN statuses s ON s.slot_id = r.status_slot WHERE r.id = ?`, [roId]);
  const r = rows[0];
  return !!r && (!!Number(r.stamped) || !isPreApproval(r.status_slot as string | null, r.group_id as string | null));
}

/** Approve what is waiting on a file (or one of them) and put its amount on the file. Returns how many. */
export async function approveWaiting(c: PoolConnection, roId: number,
  who: { userId: number; userName: string }, onlyId?: number): Promise<number> {
  const [rows] = await c.query<RowDataPacket[]>(
    `SELECT id, seq, held_total_cents, held_labor_hours FROM supplements
     WHERE ro_id = ? AND state IN ${OPEN} AND (? IS NULL OR id = ?) ORDER BY seq, id FOR UPDATE`,
    [roId, onlyId ?? null, onlyId ?? null]);
  if (!rows.length) return 0;

  await c.query(`UPDATE supplements SET state = 'approved', approved_cents = requested_cents, decided_at = CURDATE(),
      held_total_cents = NULL, held_labor_hours = NULL WHERE id IN (?)`, [rows.map(r => r.id)]);

  /* Each one carries the whole estimate's total, so the latest is the figure. A
     fee bill keeps its own amount; the repair amount is parked behind it. */
  const last = rows.filter(r => r.held_total_cents !== null).pop();
  if (last) {
    await c.query(`UPDATE repair_orders SET
        amount_cents = IF(end_prior_amount_cents IS NULL, ?, amount_cents),
        end_prior_amount_cents = IF(end_prior_amount_cents IS NULL, NULL, ?),
        labor_hours = COALESCE(?, labor_hours) WHERE id = ?`,
      [last.held_total_cents, last.held_total_cents, last.held_labor_hours, roId]);
  }
  const names = rows.map(r => Number(r.seq) ? `Supplement ${r.seq}` : 'Estimate').join(', ');
  await c.query(`INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
    [roId, `${names} approved.` + (last ? ` Approval amount set to $${(Number(last.held_total_cents) / 100).toFixed(2)}.` : ''),
     who.userId, who.userName]);
  return rows.length;
}

/** Turn one down. The file keeps the amount it has. */
export async function denyWaiting(c: PoolConnection, roId: number, id: number,
  who: { userId: number; userName: string }): Promise<number> {
  const [r] = await c.query<ResultSetHeader>(`UPDATE supplements SET state = 'denied', approved_cents = 0, decided_at = CURDATE(),
      held_total_cents = NULL, held_labor_hours = NULL WHERE id = ? AND ro_id = ? AND state IN ${OPEN}`, [id, roId]);
  if (r.affectedRows) {
    await c.query(`INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name)
      SELECT ro_id, 'auto', CONCAT(IF(seq = 0, 'Estimate', CONCAT('Supplement ', seq)), ' not approved. The amount on the file did not change.'), ?, ?
      FROM supplements WHERE id = ?`, [who.userId, who.userName, id]);
  }
  return r.affectedRows;
}
