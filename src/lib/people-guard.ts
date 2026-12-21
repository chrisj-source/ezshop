import { RowDataPacket } from 'mysql2/promise';
import { mq, mqOne } from '../db/master';
import { tqOne } from '../db/tenant';
import { Ctx, capsAt } from '../middleware/context';

/**
 * Who may touch somebody else's sign-in.
 *
 * A person has one login however many shops they work at. A shop's admin runs
 * the shop, not the login, so setting a password, issuing a code or changing
 * the email is allowed only when the login belongs entirely to shops the admin
 * also runs. Everybody else is sent a reset link, which goes to the person.
 */

/** Does this person hold the owner role at this shop? */
export async function holdsOwner(userId: number, companyId: number): Promise<boolean> {
  return !!(await mqOne<RowDataPacket>(
    `SELECT 1 AS x FROM memberships m
      WHERE m.user_id = ? AND m.company_id = ?
        AND (m.role = 'owner' OR EXISTS (SELECT 1 FROM membership_roles r
              WHERE r.user_id = m.user_id AND r.company_id = m.company_id AND r.role_key = 'owner'))`,
    [userId, companyId]));
}

export const isOwnerHere = (ctx: Ctx): boolean => ctx.roles.includes('owner');

/** Why this admin may not change that person's sign-in, or null when they may. */
export async function loginProblem(ctx: Ctx, userId: number): Promise<string | null> {
  const cid = ctx.company!.id;
  const LINK = ' Send them a reset link instead.';
  const u = await mqOne<RowDataPacket>('SELECT is_platform_owner, platform_role FROM users WHERE id = ?', [userId]);
  if (!u) return 'No such person.';
  if (Number(u.is_platform_owner) === 1 || u.platform_role !== 'none') {
    return 'This is an Easy Shop administrator’s sign-in. It cannot be changed from a shop.';
  }
  if (!isOwnerHere(ctx) && await holdsOwner(userId, cid)) return 'Only an owner can change an owner’s sign-in.';
  if (ctx.isPlatformOwner) return null;

  const staff = await tqOne<RowDataPacket>(cid, 'SELECT * FROM staff WHERE user_id = ?', [userId]);
  if (staff && Number(staff.own_login ?? 1) === 0) {
    return 'This person already had their own Easy Shop sign-in when they were added here, so only they can change it.' + LINK;
  }
  const others = await mq<RowDataPacket[]>(
    'SELECT company_id FROM memberships WHERE user_id = ? AND company_id <> ?', [userId, cid]);
  for (const o of others) {
    const at = Number(o.company_id);
    if (!(await capsAt(ctx.user.id, at)).admin
        || (await holdsOwner(userId, at) && !await holdsOwner(ctx.user.id, at))) {
      return 'This person uses the same sign-in at another shop, so it cannot be changed from here.' + LINK;
    }
  }
  return null;
}
