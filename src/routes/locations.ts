import { FastifyInstance } from 'fastify';
import { RowDataPacket } from 'mysql2/promise';
import { mexec, mq, mqOne } from '../db/master';
import { capsAt, requireCompany, requirePlatformOwner } from '../middleware/context';
import { holdsOwner } from '../lib/people-guard';
import { bringFromAnywhere, createLocation, directory, everyoneAt, groupBill, groupOf, joinGroup, leaveGroup, possibleParents, readBring, setGrant, shopsInGroup } from '../lib/locations';
import { checkImport, importsFor, startImport } from '../lib/shop-import';
import { saveTaxRule, STATE_PRESETS, TAX_PARTS, TaxPart, taxRule } from '../lib/tax';
import { seatUse, seatWarning } from '../lib/billing';

async function paudit(actor: number, companyId: number, action: string, detail: unknown): Promise<void> {
  await mexec('INSERT INTO platform_audit (actor_user_id, company_id, action, detail) VALUES (?, ?, ?, ?)',
    [actor, companyId, action, JSON.stringify(detail ?? null)]).catch(() => undefined);
}

async function people(companyId: number) {
  return mq<RowDataPacket[]>(`
    SELECT u.id, u.name, u.email, m.role FROM memberships m JOIN users u ON u.id = m.user_id
     WHERE m.company_id = ? AND m.status = 'active' ORDER BY u.name`, [companyId]);
}

/** An admin there; here, what this session already may do. */
async function mayAddAt(
  ctx: { user: { id: number }; caps: { admin: boolean }; company: { id: number } | null }, shopId: number
): Promise<boolean> {
  return ctx.company?.id === shopId ? ctx.caps.admin : (await capsAt(ctx.user.id, shopId)).admin;
}

export async function registerLocations(app: FastifyInstance): Promise<void> {

  /* ------------------------------------------------------ platform admin */

  app.get('/api/platform/companies/:id/group', async (req, reply) => {
    const ctx = requirePlatformOwner(req, reply);
    if (!ctx) return;
    const id = Number((req.params as { id: string }).id);
    const g = await groupOf(id);
    const isLocation = !!g && g.parentId !== id;
    /* Everybody in the group, wherever they work, so a person can go from any
       shop in it to any other. A shop on its own has only its own people. */
    const me = await mqOne<RowDataPacket>('SELECT name FROM companies WHERE id = ?', [id]);
    const everyone = g ? await directory(g.id) : await everyoneAt([{ id, name: String(me?.name ?? '') }]);
    const owners = (await people(id)).filter(p => p.role === 'owner').map(p => Number(p.id));
    const shops = g ? await shopsInGroup(g.id) : [];
    /* Only a shop on its own can be made a location. */
    const parents = shops.length > 1 || isLocation ? [] : await possibleParents(id);
    return { group: g, shops, isLocation, everyone, owners, parents };
  });

  /** Make a shop that already exists a location of another. */
  app.put('/api/platform/companies/:id/group', async (req, reply) => {
    const ctx = requirePlatformOwner(req, reply);
    if (!ctx) return;
    const id = Number((req.params as { id: string }).id);
    const parentId = Number((req.body as { parentId?: number })?.parentId);
    if (!parentId) return reply.code(400).send({ error: 'Pick the parent shop.' });
    try {
      const groupId = await joinGroup(id, parentId);
      await paudit(ctx.user.id, id, 'location.joined', { parent: parentId, groupId });
      return { ok: true };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.delete('/api/platform/companies/:id/group', async (req, reply) => {
    const ctx = requirePlatformOwner(req, reply);
    if (!ctx) return;
    const id = Number((req.params as { id: string }).id);
    try {
      const parent = await leaveGroup(id);
      await paudit(ctx.user.id, id, 'location.left', { parent });
      return { ok: true };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  /** Bring people into this shop from any other in its group. */
  app.post('/api/platform/companies/:id/bring', async (req, reply) => {
    const ctx = requirePlatformOwner(req, reply);
    if (!ctx) return;
    const id = Number((req.params as { id: string }).id);
    const g = await groupOf(id);
    if (!g) return reply.code(400).send({ error: 'This shop is not in a group.' });
    const items = readBring((req.body as { people?: unknown })?.people);
    try {
      const n = await bringFromAnywhere(id, items, { id: ctx.user.id, name: ctx.user.name });
      await paudit(ctx.user.id, id, 'location.people_added', { people: items });
      return { ok: true, added: n, seatWarning: seatWarning(await seatUse(id)) };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  /** A new location under this shop: provisioned, joined to the group, set up from the parent. */
  app.post('/api/platform/companies/:id/locations', async (req, reply) => {
    const ctx = requirePlatformOwner(req, reply);
    if (!ctx) return;
    const id = Number((req.params as { id: string }).id);
    const b = req.body as { name?: string; slug?: string; city?: string; state?: string;
      extraSeatBlocks?: number; people?: unknown };
    if (!b.name || !b.slug) return reply.code(400).send({ error: 'Name and slug are required.' });
    try {
      const out = await createLocation(id, {
        name: b.name, slug: b.slug, city: b.city, state: b.state,
        extraSeatBlocks: b.extraSeatBlocks, bring: readBring(b.people)
      }, ctx.user.id);
      await paudit(ctx.user.id, out.companyId, 'location.created', { parent: id, ...out });
      return out;
    } catch (e) {
      req.log.error(e);
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  /* ------------------------------------- another shop's records, copied in */

  app.get('/api/platform/companies/:id/imports', async (req, reply) => {
    const ctx = requirePlatformOwner(req, reply);
    if (!ctx) return;
    return { imports: await importsFor(Number((req.params as { id: string }).id)) };
  });

  /** What would come across, and anything in the way. Changes nothing. */
  app.get('/api/platform/companies/:id/imports/check', async (req, reply) => {
    const ctx = requirePlatformOwner(req, reply);
    if (!ctx) return;
    try {
      return await checkImport(Number((req.query as { from?: string }).from), Number((req.params as { id: string }).id));
    } catch (e) {
      req.log.error(e);
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.post('/api/platform/companies/:id/imports', async (req, reply) => {
    const ctx = requirePlatformOwner(req, reply);
    if (!ctx) return;
    const id = Number((req.params as { id: string }).id);
    const b = req.body as { fromId?: number; people?: boolean };
    try {
      const r = await startImport(Number(b?.fromId), id, { people: b?.people === true },
        { id: ctx.user.id, name: ctx.user.name }, e => req.log.error(e));
      await paudit(ctx.user.id, id, 'shop.copied_in', { importId: r.id, fromId: b.fromId, people: b.people === true });
      return { id: r.id };
    } catch (e) {
      req.log.error(e);
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  /* ------------------------------------------------- inside a shop */

  /**
   * The group as this shop sees it. The parent's admins see the bill and the
   * combined-reports grants.
   */
  app.get('/api/locations', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const cid = ctx.company!.id;
    const g = await groupOf(cid);
    if (!g) return { group: null };
    const isParent = g.parentId === cid;
    const shops = (await shopsInGroup(g.id)).map(s => ({ id: s.id, name: s.name, city: s.city, isParent: !!Number(s.is_parent) }));
    const out: Record<string, unknown> = { group: g, isParent, shops };
    if (ctx.caps.admin && isParent) {
      out.bill = await groupBill(g.id);
      const granted = await mq<RowDataPacket[]>('SELECT user_id FROM group_report_grants WHERE group_id = ?', [g.id]);
      const set = new Set(granted.map(r => Number(r.user_id)));
      out.grants = (await people(cid)).map(p => ({ id: p.id, name: p.name, role: p.role, granted: set.has(Number(p.id)) }));
    }
    return out;
  });

  app.put('/api/locations/grants', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.admin) return reply.code(403).send({ error: 'Owner only' });
    const cid = ctx.company!.id;
    const g = await groupOf(cid);
    if (!g || g.parentId !== cid) return reply.code(403).send({ error: 'Combined reports are granted at the parent shop.' });
    const { userId, on } = req.body as { userId: number; on: boolean };
    const mem = await mqOne<RowDataPacket>("SELECT 1 AS x FROM memberships WHERE user_id = ? AND company_id = ? AND status = 'active'", [userId, cid]);
    if (!mem) return reply.code(400).send({ error: 'Not on this shop.' });
    await setGrant(g.id, Number(userId), !!on, ctx.user.id);
    return { ok: true };
  });

  /**
   * The company directory: everybody at every shop in the group. For admins.
   * `targets` are the shops this person may add somebody to, which is wherever
   * they are an admin themselves, not only the shop they are signed in to.
   */
  app.get('/api/locations/directory', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.admin) return reply.code(403).send({ error: 'Owner only' });
    const g = await groupOf(ctx.company!.id);
    if (!g) return { group: null, shops: [], targets: [], people: [] };
    const shops = (await shopsInGroup(g.id)).map(s => ({
      id: Number(s.id), name: String(s.name), seats: Number(s.seats), seatsUsed: Number(s.seats_used) }));
    const may = await Promise.all(shops.map(s => mayAddAt(ctx, s.id)));
    return { group: g, shops, targets: shops.filter((_, i) => may[i]).map(s => s.id), people: await directory(g.id) };
  });

  app.post('/api/locations/bring', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.admin) return reply.code(403).send({ error: 'Owner only' });
    const b = req.body as { toId?: number; people?: unknown };
    const toId = Number(b.toId ?? ctx.company!.id);
    const items = readBring(b.people);
    if (!items.length) return reply.code(400).send({ error: 'Tick somebody to add.' });
    const here = await groupOf(ctx.company!.id), there = await groupOf(toId);
    if (!here || !there || here.id !== there.id) return reply.code(400).send({ error: 'Pick a shop in the group.' });
    /* Roles come across with the person, so an owner is only brought by an owner. */
    if (!ctx.isPlatformOwner && !await holdsOwner(ctx.user.id, toId)) {
      for (const i of items) {
        if (await holdsOwner(i.userId, i.fromId)) return reply.code(403).send({ error: 'Only an owner there can bring an owner across.' });
      }
    }
    if (!await mayAddAt(ctx, toId)) return reply.code(403).send({ error: 'You are not an admin at that shop.' });
    try {
      const n = await bringFromAnywhere(toId, items, { id: ctx.user.id, name: ctx.user.name });
      return { ok: true, added: n, seatWarning: seatWarning(await seatUse(toId)) };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  /* ------------------------------------------------------------- tax */

  app.get('/api/admin/tax', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.admin) return reply.code(403).send({ error: 'Owner only' });
    return { rule: await taxRule(ctx.company!.id), parts: TAX_PARTS, presets: STATE_PRESETS };
  });

  app.put('/api/admin/tax', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.admin) return reply.code(403).send({ error: 'Owner only' });
    const b = req.body as { rate?: number; applies?: string[] };
    const rate = Number(b.rate);
    if (!Number.isFinite(rate) || rate < 0 || rate > 20) return reply.code(400).send({ error: 'The rate is a percentage between 0 and 20.' });
    await saveTaxRule(ctx.company!.id, Math.round(rate * 1000) / 1000,
      (b.applies ?? []).filter((p): p is TaxPart => TAX_PARTS.includes(p as TaxPart)));
    return { ok: true, rule: await taxRule(ctx.company!.id) };
  });
}
