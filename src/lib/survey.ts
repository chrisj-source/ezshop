import { RowDataPacket } from 'mysql2/promise';
import { tq } from '../db/tenant';
import { Ctx } from '../middleware/context';
import { isOwnerHere } from './people-guard';

/*
 * The return survey (tenant 056) is read by the shop's owners and nobody else.
 * It is not on the signed PDF and not in the file's notes. Anything that shows
 * it goes through here.
 */

/** The survey rows for owners. Everybody else gets an empty list. */
export async function surveysFor(ctx: Ctx, where: { roId?: number; clientId?: number }): Promise<RowDataPacket[]> {
  if (!isOwnerHere(ctx)) return [];
  const cid = ctx.company!.id;
  const rows = await tq<RowDataPacket[]>(cid, `
    SELECT vr.id, vr.ro_id, r.ro_number, vr.returned_on, vr.clean_score, vr.comm_score, vr.repair_score,
           vr.comment, vr.signer_name, vr.user_name, vr.review_answer, vr.rental_provider, vr.rental_picked_up
      FROM vehicle_returns vr JOIN repair_orders r ON r.id = vr.ro_id
     WHERE ${where.roId ? 'vr.ro_id = ?' : 'r.client_id = ?'}
     ORDER BY vr.signed_at DESC`, [where.roId ?? where.clientId]).catch(() => []);
  return rows.map(r => ({
    ...r,
    returned_on: r.returned_on instanceof Date ? r.returned_on.toISOString().slice(0, 10) : String(r.returned_on).slice(0, 10)
  })) as RowDataPacket[];
}

