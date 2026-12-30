import { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { tqOne } from '../db/tenant';

/**
 * A customer's name corrected on a lead.
 *
 * The name is kept in more than one place: the lead, the client record its file
 * points at, and a copy on every appointment. All of them change together, in
 * the caller's transaction. A signed work order never changes, and neither do
 * notes and messages already written.
 */

/** The file this lead is on, and whose record the name is held on there. */
export interface NameOnFile {
  roId: number; roNumber: string; clientId: number | null; kind: string | null; clientName: string | null;
  /** How many files that client has. All of them show the new name. */
  files: number; moved: boolean;
}

export async function nameOnFile(companyId: number, roId: unknown): Promise<NameOnFile | null> {
  if (!roId) return null;
  const r = await tqOne<RowDataPacket>(companyId, `
    SELECT r.id, r.ro_number, r.client_id, r.moved_to_company_id, c.kind, c.name,
           (SELECT COUNT(*) FROM repair_orders o WHERE o.client_id = r.client_id) AS files
      FROM repair_orders r LEFT JOIN clients c ON c.id = r.client_id WHERE r.id = ?`, [Number(roId)]);
  return r ? { roId: Number(r.id), roNumber: String(r.ro_number), clientId: r.client_id ? Number(r.client_id) : null,
    kind: r.kind ?? null, clientName: r.name ?? null, files: Number(r.files), moved: !!r.moved_to_company_id } : null;
}

/**
 * Put the name everywhere but the lead row itself, which the caller writes.
 * A wholesale or insurance account on the file is not this customer, and it is
 * shared by other files, so it is never renamed.
 */
export async function renameEverywhere(c: PoolConnection, leadId: number, name: string, file: NameOnFile | null,
  who: { id: number; name: string }): Promise<{ appointments: number[]; client: boolean }> {
  const ours = !!file && (!file.clientId || file.kind === 'retail');
  let client = false;
  if (file && ours && file.clientName !== name) {
    if (file.clientId) await c.query('UPDATE clients SET name = ? WHERE id = ?', [name, file.clientId]);
    else {
      const [x] = await c.query<ResultSetHeader>("INSERT INTO clients (kind, name) VALUES ('retail', ?)", [name]);
      await c.query('UPDATE repair_orders SET client_id = ? WHERE id = ?', [x.insertId, file.roId]);
      await c.query('UPDATE vehicles v JOIN repair_orders r ON r.vehicle_id = v.id SET v.client_id = ? WHERE r.id = ? AND v.client_id IS NULL', [x.insertId, file.roId]);
    }
    client = true;
    await c.query("INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)",
      [file.roId, `Customer name changed from ${file.clientName || '(blank)'} to ${name}, on the lead.`, who.id, who.name]);
  }

  const mine = !file || !ours ? 'a.lead_id = ?'
    : file.clientId ? '(a.lead_id = ? OR a.ro_id IN (SELECT id FROM repair_orders WHERE client_id = ?))' : '(a.lead_id = ? OR a.ro_id = ?)';
  const args = !file || !ours ? [leadId] : [leadId, file.clientId ?? file.roId];
  const [rows] = await c.query<RowDataPacket[]>(
    `SELECT a.id, a.cancelled_at IS NULL AND a.starts_at >= NOW() - INTERVAL 1 DAY AS ahead FROM appointments a WHERE ${mine} AND a.customer_name <> ?`, [...args, name.slice(0, 160)]);
  if (rows.length) await c.query('UPDATE appointments SET customer_name = ? WHERE id IN (?)', [name.slice(0, 160), rows.map(r => r.id)]);

  await c.query('UPDATE funnel_requests SET customer_name = ? WHERE lead_id = ?', [name.slice(0, 160), leadId]);
  /* Filled in and not signed yet. Left alone, it would put the old name back when it is signed. */
  await c.query("UPDATE work_order_drafts SET data = JSON_SET(data, '$.name', ?) WHERE lead_id = ? AND data IS NOT NULL", [name, leadId]);
  return { appointments: rows.filter(r => Number(r.ahead)).map(r => Number(r.id)), client };
}
