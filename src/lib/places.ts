import { RowDataPacket } from 'mysql2/promise';
import { mq } from '../db/master';
import { Caps } from '../permissions';
import { capsAt, companyFeatures, Ctx } from '../middleware/context';

/**
 * Messages and texts follow the person, not the shop they are signed in to. Somebody
 * who works at more than one location of an account sees their own messages, and the
 * customer texts they may read there, from all of them. Nothing is copied: each row
 * stays in the database of its shop, so reading it there is reading it once.
 */
export interface Place { cid: number; name: string | null }

/** The shop they are in, then every other open location of the account where they work now. */
export async function placesFor(ctx: Ctx): Promise<Place[]> {
  const cid = ctx.company!.id;
  const others = await mq<RowDataPacket[]>(`
    SELECT c.id, c.name FROM companies h
      JOIN companies c ON c.group_id = h.group_id AND c.id <> h.id AND c.status IN ('trial','active')
      JOIN memberships m ON m.company_id = c.id AND m.user_id = ? AND m.status = 'active'
     WHERE h.id = ? ORDER BY c.id`, [ctx.user.id, cid]).catch(() => []);
  return [{ cid, name: null }, ...others.map(o => ({ cid: Number(o.id), name: String(o.name) }))];
}

/** What they may do there is what their roles there allow, never what they allow here. */
export async function accessAt(ctx: Ctx, p: Place): Promise<{ caps: Caps; features: Set<string> }> {
  if (p.name === null) return { caps: ctx.caps, features: ctx.features };
  const [caps, features] = await Promise.all([capsAt(ctx.user.id, p.cid), companyFeatures(p.cid)]);
  return { caps, features: new Set(features) };
}

/** One location that cannot be read must not empty the list for the rest. */
export async function everywhere<P extends Place, T>(places: P[], fn: (p: P) => Promise<T>, none: T): Promise<T[]> {
  return Promise.all(places.map(p => p.name !== null ? fn(p).catch(() => none) : fn(p)));
}

/** '12' is a row here. '7-12' is row 12 at shop 7. */
export function split(id: unknown): { shop: number | null; id: number } | null {
  const m = /^(?:(\d+)-)?(\d+)$/.exec(String(id));
  return m ? { shop: m[1] ? Number(m[1]) : null, id: Number(m[2]) } : null;
}

export function placeIn<P extends Place>(places: P[], id: unknown): { p: P; id: number } | null {
  const s = split(id);
  if (!s) return null;
  const p = places.find(x => s.shop === null ? x.name === null : x.name !== null && x.cid === s.shop);
  return p ? { p, id: s.id } : null;
}

/** What the screens are given: an id they can send back, and the shop if it is another. */
export const idAt = (p: Place, id: unknown): number | string => p.name === null ? Number(id) : `${p.cid}-${id}`;
