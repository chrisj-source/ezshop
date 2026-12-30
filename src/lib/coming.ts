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

/** When a file was last opened for each of these phone numbers. */
export async function openedFor(cid: number, tens: string[]): Promise<Map<string, number>> {
  const phones = [...new Set(tens.filter(p => p.length === 10))];
  const here = phones.length ? await tq<RowDataPacket[]>(cid, `
    SELECT ${TEN('c.phone')} AS ten, MAX(r.opened_at) AS opened
      FROM repair_orders r JOIN clients c ON c.id = r.client_id
     WHERE r.voided_at IS NULL AND c.kind = 'retail' AND r.opened_at > DATE_SUB(NOW(), INTERVAL 120 DAY) AND ${TEN('c.phone')} IN (?)
     GROUP BY ten`, [phones]) : [];
  return new Map(here.map(h => [String(h.ten), new Date(h.opened as Date).getTime()]));
}

export async function comingIn(cid: number, tz: string) {
  const rows = await tq<RowDataPacket[]>(cid, `
    SELECT a.id, DATE_FORMAT(a.starts_at, '%Y-%m-%d %H:%i') AS at, a.customer_name, a.vehicle_text, a.phone,
           ${TEN('a.phone')} AS ten, a.created_at, a.lead_id, l.lead_number, l.vehicle_text AS lead_vehicle, l.owner_user_id, s.display_name AS rep
      FROM appointments a
      LEFT JOIN leads l ON l.id = a.lead_id
      LEFT JOIN staff s ON s.user_id = l.owner_user_id
     WHERE a.kind = 'drop' AND a.cancelled_at IS NULL AND a.ro_id IS NULL
       AND a.starts_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) AND a.starts_at < DATE_ADD(NOW(), INTERVAL 31 DAY)
       AND (l.id IS NULL OR (l.ro_id IS NULL AND l.deleted_at IS NULL AND l.state <> 'lost'))
     ORDER BY a.starts_at, a.id LIMIT 200`);

  const opened = await openedFor(cid, rows.map(r => String(r.ten)));

  const now = Date.now();
  return rows.filter(r => !((opened.get(String(r.ten)) ?? 0) > new Date(r.created_at as Date).getTime())).map(r => {
    const t = atShopWallClock(String(r.at), tz);
    return {
      id: Number(r.id), at: String(r.at), late: !!t && t.getTime() < now,
      customer: r.customer_name as string, vehicle: (r.vehicle_text || r.lead_vehicle || null) as string | null,
      phone: (r.phone ?? null) as string | null, leadNumber: (r.lead_number ?? null) as string | null, rep: (r.rep ?? null) as string | null
    };
  });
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
