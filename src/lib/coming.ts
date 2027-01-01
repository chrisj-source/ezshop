/**
 * Cars booked in and not here yet: drop-offs on the Schedule with no file.
 *
 * Read from the appointments, never copied. A drop-off leaves the list when it
 * is cancelled, when it gets a file, or when a file is opened for the same phone
 * number after it was booked, which is what a check-in at the door does.
 */
import { RowDataPacket } from 'mysql2/promise';
import { tq, tqOne } from '../db/tenant';
import { atShopWallClock } from './shophours';

export const SCHEDULED_SLOT = 'intake.scheduled';

const TEN = (col: string) => `RIGHT(REGEXP_REPLACE(COALESCE(${col}, ''), '[^0-9]', ''), 10)`;

/**
 * Which of these phone numbers' drop-offs are already here: a file was opened for
 * the same number after the drop-off was booked. One file accounts for one
 * drop-off, so a customer bringing three cars is still expected for the other
 * two. The file's model picks which one; otherwise it is the earliest.
 */
export async function alreadyHere(cid: number, tens: string[]): Promise<Set<number>> {
  const phones = [...new Set(tens.filter(p => p.length === 10))], out = new Set<number>();
  if (!phones.length) return out;
  /* A file that came from a lead has its own drop-off, or had none. */
  const files = await tq<RowDataPacket[]>(cid, `
    SELECT ${TEN('c.phone')} AS ten, r.opened_at, v.model
      FROM repair_orders r JOIN clients c ON c.id = r.client_id LEFT JOIN vehicles v ON v.id = r.vehicle_id
     WHERE r.voided_at IS NULL AND c.kind = 'retail' AND r.opened_at > DATE_SUB(NOW(), INTERVAL 120 DAY) AND ${TEN('c.phone')} IN (?)
       AND NOT EXISTS (SELECT 1 FROM leads l WHERE l.ro_id = r.id)
       AND NOT EXISTS (SELECT 1 FROM appointments a WHERE a.ro_id = r.id AND a.kind = 'drop' AND a.cancelled_at IS NULL)
     ORDER BY r.opened_at`, [phones]);
  if (!files.length) return out;
  const P = "COALESCE(NULLIF(a.phone, ''), l.phone)";
  const drops = await tq<RowDataPacket[]>(cid, `
    SELECT a.id, ${TEN(P)} AS ten, a.created_at, CONCAT_WS(' ', a.vehicle_text, l.vehicle_text) AS car
      FROM appointments a LEFT JOIN leads l ON l.id = a.lead_id
     WHERE a.kind = 'drop' AND a.cancelled_at IS NULL AND a.ro_id IS NULL AND (l.id IS NULL OR l.ro_id IS NULL)
       AND a.starts_at > DATE_SUB(NOW(), INTERVAL 30 DAY) AND ${TEN(P)} IN (?)
     ORDER BY a.starts_at, a.id`, [phones]);
  for (const f of files) {
    const mine = drops.filter(d => d.ten === f.ten && !out.has(Number(d.id)) && new Date(f.opened_at as Date) > new Date(d.created_at as Date));
    const model = String(f.model ?? '').trim().toLowerCase();
    const hit = (model && mine.find(d => String(d.car).toLowerCase().includes(model))) || mine[0];
    if (hit) out.add(Number(hit.id));
  }
  return out;
}

export async function comingIn(cid: number, tz: string) {
  const rows = await tq<RowDataPacket[]>(cid, `
    SELECT a.id, DATE_FORMAT(a.starts_at, '%Y-%m-%d %H:%i') AS at, a.customer_name, a.vehicle_text, a.phone,
           ${TEN("COALESCE(NULLIF(a.phone, ''), l.phone)")} AS ten, a.lead_id, l.lead_number, l.vehicle_text AS lead_vehicle, l.owner_user_id, s.display_name AS rep
      FROM appointments a
      LEFT JOIN leads l ON l.id = a.lead_id
      LEFT JOIN staff s ON s.user_id = l.owner_user_id
     WHERE a.kind = 'drop' AND a.cancelled_at IS NULL AND a.ro_id IS NULL
       AND a.starts_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) AND a.starts_at < DATE_ADD(NOW(), INTERVAL 31 DAY)
       AND (l.id IS NULL OR (l.ro_id IS NULL AND l.deleted_at IS NULL AND l.state <> 'lost'))
     ORDER BY a.starts_at, a.id LIMIT 200`);

  const here = await alreadyHere(cid, rows.map(r => String(r.ten)));

  const now = Date.now();
  return rows.filter(r => !here.has(Number(r.id))).map(r => {
    const t = atShopWallClock(String(r.at), tz);
    return {
      id: Number(r.id), at: String(r.at), late: !!t && t.getTime() < now,
      customer: r.customer_name as string, vehicle: (r.vehicle_text || r.lead_vehicle || null) as string | null,
      phone: (r.phone ?? null) as string | null, leadNumber: (r.lead_number ?? null) as string | null, rep: (r.rep ?? null) as string | null
    };
  });
}

/** Leads whose drop-off date staff marked as not set yet, and nothing is booked. */
export async function noDateYet(cid: number) {
  const rows = await tq<RowDataPacket[]>(cid, `
    SELECT l.id, l.lead_number, TRIM(CONCAT_WS(' ', l.first_name, l.last_name)) AS customer, l.vehicle_text, l.phone, s.display_name AS rep
      FROM leads l LEFT JOIN staff s ON s.user_id = l.owner_user_id
     WHERE l.drop_tbd = 1 AND l.ro_id IS NULL AND l.deleted_at IS NULL AND l.state NOT IN ('won','lost')
       AND NOT EXISTS (SELECT 1 FROM appointments a WHERE a.lead_id = l.id AND a.kind = 'drop' AND a.cancelled_at IS NULL)
     ORDER BY l.received_at LIMIT 100`);
  return rows.map(r => ({ id: null, leadId: Number(r.id), at: null, late: false, customer: (r.customer || r.lead_number) as string, vehicle: (r.vehicle_text ?? null) as string | null,
    phone: (r.phone ?? null) as string | null, leadNumber: r.lead_number as string, rep: (r.rep ?? null) as string | null, confirm: null }));
}

/**
 * Where a file made from a lead opens: Drop-off Scheduled while the drop-off is
 * more than an hour away, Vehicle Arrived otherwise, or when the shop has
 * switched the status off.
 */
export async function openingSlot(cid: number, leadId: number, tz: string): Promise<{ slot: string; label: string }> {
  const arrived = { slot: 'intake.arrived', label: 'Vehicle Arrived' };
  const a = await tqOne<RowDataPacket>(cid, `
    SELECT DATE_FORMAT(MAX(starts_at), '%Y-%m-%d %H:%i') AS at FROM appointments
     WHERE lead_id = ? AND kind = 'drop' AND cancelled_at IS NULL`, [leadId]);
  const t = a?.at ? atShopWallClock(String(a.at), tz) : null;
  if (!t || t.getTime() < Date.now() + 3600_000) return arrived;
  const s = await tqOne<RowDataPacket>(cid, 'SELECT label FROM statuses WHERE slot_id = ? AND visible = 1', [SCHEDULED_SLOT]);
  return s ? { slot: SCHEDULED_SLOT, label: String(s.label) } : arrived;
}
