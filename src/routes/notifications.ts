import { FastifyInstance } from 'fastify';
import { RowDataPacket } from 'mysql2/promise';
import { tq, tqOne, texec } from '../db/tenant';
import { mq } from '../db/master';
import { Ctx, requireCompany } from '../middleware/context';
import { audit } from '../lib/audit';
import { actorFrom } from './audit';
import { unreadTexts } from './texts';
import {
  ROUTE_ROLES, ROUTE_ASSIGNED, allRoutes, saveRoutes, routingConfigured,
  defaultRoutesFor, RouteRow
} from '../lib/status-routes';

/**
 * Tags follow the person, not the shop they are in. Somebody who works at more than
 * one location of the same account sees tags from all of them, wherever they are
 * signed in. Only their own tags, only where they still work; every other kind of
 * message stays with its shop. Each stays in the database of the shop it came from,
 * so reading or deleting it there is reading or deleting it once.
 */
interface Place { cid: number; name: string | null; only: string }

async function placesFor(ctx: Ctx): Promise<Place[]> {
  const cid = ctx.company!.id;
  const others = await mq<RowDataPacket[]>(`
    SELECT c.id, c.name FROM companies h
      JOIN companies c ON c.group_id = h.group_id AND c.id <> h.id AND c.status IN ('trial','active')
      JOIN memberships m ON m.company_id = c.id AND m.user_id = ? AND m.status = 'active'
     WHERE h.id = ? ORDER BY c.id`, [ctx.user.id, cid]).catch(() => []);
  return [{ cid, name: null, only: '' },
    ...others.map(o => ({ cid: Number(o.id), name: String(o.name), only: " AND event_key = 'mention'" }))];
}

/** One location that cannot be read must not empty the list for the rest. */
async function everywhere<T>(places: Place[], fn: (p: Place) => Promise<T>, none: T): Promise<T[]> {
  return Promise.all(places.map((p, i) => i ? fn(p).catch(() => none) : fn(p)));
}

/** '12' is a message here. '7-12' is message 12 at shop 7. */
function split(id: unknown): { shop: number | null; id: number } | null {
  const m = /^(?:(\d+)-)?(\d+)$/.exec(String(id));
  return m ? { shop: m[1] ? Number(m[1]) : null, id: Number(m[2]) } : null;
}

async function placeOf(ctx: Ctx, id: unknown): Promise<{ p: Place; id: number } | null> {
  const s = split(id);
  if (!s) return null;
  const p = (await placesFor(ctx)).find(x => s.shop === null ? x.name === null : x.name !== null && x.cid === s.shop);
  return p ? { p, id: s.id } : null;
}

/** What the screens are given: an id they can send back, and the shop if it is another. */
const shown = (p: Place, r: RowDataPacket) =>
  p.name === null ? { ...r, shop_id: null, shop_name: null } : { ...r, id: `${p.cid}-${r.id}`, shop_id: p.cid, shop_name: p.name };

/**
 * Messages.
 *
 * One row per recipient, which is what `notifications` has always been: a parts
 * arrival with three subscribers is three rows. Read, deleted and every send
 * attempt hang off the recipient's own row, so email and SMS become extra
 * deliveries on a message that already exists rather than a parallel system.
 *
 * Deleting is per person and destroys nothing. The row keeps `deleted_at`, the
 * list stops showing it, and the audit log keeps the fact that it was sent.
 */
export async function registerNotifications(app: FastifyInstance): Promise<void> {

  const LIST = `
    SELECT n.id, n.event_key, n.ro_id, n.lead_id, n.title, n.body, n.read_at, n.created_at,
           n.dispatch_state, r.ro_number, l.lead_number
    FROM notifications n
    LEFT JOIN repair_orders r ON r.id = n.ro_id
    LEFT JOIN leads l ON l.id = n.lead_id
    WHERE n.user_id = ? AND n.deleted_at IS NULL`;

  /**
   * The list, filtered. `new` is unread, `old` is read — the two words the shop
   * actually uses; nothing is aged out by date.
   */
  app.get('/api/inbox', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const q = req.query as { filter?: string; limit?: string; q?: string };

    const filter = q.filter === 'new' ? 'new' : q.filter === 'old' ? 'old' : 'all';
    const limit = Math.min(400, Math.max(20, Number(q.limit) || 150));

    const where: string[] = [];
    const args: unknown[] = [ctx.user.id];
    if (filter === 'new') where.push('n.read_at IS NULL');
    if (filter === 'old') where.push('n.read_at IS NOT NULL');
    if (q.q && q.q.trim()) {
      const like = '%' + q.q.trim() + '%';
      where.push('(n.title LIKE ? OR n.body LIKE ? OR r.ro_number LIKE ?)');
      args.push(like, like, like);
    }

    const places = await placesFor(ctx);
    const rows = (await everywhere(places, async p => (await tq<RowDataPacket[]>(p.cid,
      `${LIST}${p.only.replace('event_key', 'n.event_key')} ${where.length ? 'AND ' + where.join(' AND ') : ''}
       ORDER BY n.created_at DESC, n.id DESC LIMIT ${limit}`, args)).map(r => shown(p, r) as RowDataPacket), [] as RowDataPacket[])).flat();
    if (places.length > 1) {
      rows.sort((a, b) => new Date(String(b.created_at)).getTime() - new Date(String(a.created_at)).getTime());
      rows.length = Math.min(rows.length, limit);
    }

    const tallies = (await everywhere(places, p => tq<RowDataPacket[]>(p.cid, `
      SELECT SUM(read_at IS NULL) AS unread, SUM(read_at IS NOT NULL) AS read_count, COUNT(*) AS total
      FROM notifications WHERE user_id = ? AND deleted_at IS NULL${p.only}`, [ctx.user.id]), [] as RowDataPacket[])).flat();
    const sum = (k: string): number => tallies.reduce((n, t) => n + Number(t[k] ?? 0), 0);

    return {
      items: rows,
      filter,
      unread: sum('unread'),
      old: sum('read_count'),
      total: sum('total')
    };
  });

  app.get('/api/inbox/count', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const n = await everywhere(await placesFor(ctx), async p => Number((await tq<RowDataPacket[]>(p.cid,
      `SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL AND deleted_at IS NULL${p.only}`,
      [ctx.user.id]))[0]?.n ?? 0), 0);
    return { unread: n.reduce((a, b) => a + b, 0), texts: await unreadTexts(ctx) };
  });

  /** One message and its delivery record — in-app now, email and SMS later. */
  app.get('/api/inbox/:id', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const at = await placeOf(ctx, (req.params as { id: string }).id);
    if (!at) return reply.code(404).send({ error: 'No such message.' });
    const { p, id } = at, cid = p.cid;

    const row = await tqOne<RowDataPacket>(cid, `
      SELECT n.*, r.ro_number, l.lead_number
      FROM notifications n
      LEFT JOIN repair_orders r ON r.id = n.ro_id
      LEFT JOIN leads l ON l.id = n.lead_id
      WHERE n.id = ? AND n.user_id = ?${p.only.replace('event_key', 'n.event_key')}`, [id, ctx.user.id]);
    if (!row) return reply.code(404).send({ error: 'No such message.' });

    const deliveries = await tq<RowDataPacket[]>(cid, `
      SELECT channel, address, state, provider_ref, error, created_at, sent_at
      FROM notification_deliveries WHERE notification_id = ? ORDER BY id`, [id]);

    return {
      message: shown(p, row),
      /* The in-app row always exists; the other two are off until a shop turns
         them on, and "off" is a real answer rather than a missing one. */
      deliveries: ['app', 'email', 'sms'].map(ch => {
        const d = deliveries.find(x => x.channel === ch);
        return d
          ? { channel: ch, address: d.address, state: d.state, at: d.sent_at ?? d.created_at, error: d.error }
          : { channel: ch, address: null, state: 'off', at: null, error: null };
      })
    };
  });

  /** Flip one message either way — unread matters as much as read. */
  app.post('/api/inbox/:id/read', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const { read } = req.body as { read?: boolean };
    const at = await placeOf(ctx, (req.params as { id: string }).id);
    if (!at) return reply.code(404).send({ error: 'No such message.' });
    await texec(at.p.cid,
      `UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ?${at.p.only}`,
      [read === false ? null : new Date(), at.id, ctx.user.id]
    );
    return { ok: true };
  });

  app.post('/api/inbox/mark-all', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const { read, filter } = req.body as { read?: boolean; filter?: string };
    /* Marking all read from the New tab means the ones on screen, not the lot. */
    const only = filter === 'new' ? ' AND read_at IS NULL'
      : filter === 'old' ? ' AND read_at IS NOT NULL' : '';
    await everywhere(await placesFor(ctx), p => texec(p.cid,
      `UPDATE notifications SET read_at = ? WHERE user_id = ? AND deleted_at IS NULL${only}${p.only}`,
      [read === false ? null : new Date(), ctx.user.id]).then(() => 0), 0);
    return { ok: true };
  });

  /**
   * Delete, for this person only. Nothing is removed: the row is marked, the
   * other recipients' copies are untouched, and the audit log keeps the send.
   */
  app.post('/api/inbox/delete', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const b = req.body as { ids?: Array<number | string>; all?: 'old' | 'read' };
    const wanted = (b.ids ?? []).map(split).filter((x): x is NonNullable<typeof x> => !!x);

    /* "Delete everything I have already read" — the one bulk action worth
       having, and the only one that does not need a selection. */
    const allRead = b.all === 'old' || b.all === 'read';

    const gone = await everywhere(await placesFor(ctx), async p => {
      const ids = allRead
        ? (await tq<RowDataPacket[]>(p.cid,
            `SELECT id FROM notifications WHERE user_id = ? AND read_at IS NOT NULL AND deleted_at IS NULL${p.only}`,
            [ctx.user.id])).map(r => Number(r.id))
        : wanted.filter(w => p.name === null ? w.shop === null : w.shop === p.cid).map(w => w.id);
      if (!ids.length) return 0;

      const { affectedRows } = await texec(p.cid,
        `UPDATE notifications SET deleted_at = NOW()
          WHERE user_id = ? AND deleted_at IS NULL${p.only} AND id IN (${ids.map(() => '?').join(',')})`,
        [ctx.user.id, ...ids]);

      if (affectedRows) await audit(p.cid, actorFrom(req), {
        entity: 'notification', action: 'deleted', area: 'Messages',
        label: `${affectedRows} message${affectedRows === 1 ? '' : 's'} deleted from ${ctx.user.name}’s list`,
        detail: { ids },
        /* Their own inbox, not the record — a delete here is housekeeping. */
        sensitive: false
      });
      return affectedRows;
    }, 0);
    const affectedRows = gone.reduce((a, n) => a + n, 0);

    return { ok: true, deleted: affectedRows };
  });

  /* ------------------------------------------------- who a status change messages */

  /**
   * The routing grid: every status on this shop's board against the ten
   * targets. Read by Admin › Notifications.
   *
   * Six targets are roles — everyone holding the role hears. Four are the
   * person assigned to a trade on the file, and they send to that person only;
   * an unassigned trade messages nobody rather than falling back to everyone
   * who could have done the work.
   */
  app.get('/api/status-routing', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.managePermissions) return reply.code(403).send({ error: 'Not permitted' });
    const cid = ctx.company!.id;

    const [statuses, roles, routes, configured] = await Promise.all([
      /* Written against column names the schema never had — \`s.module\`,
         \`s.enabled\`, \`g.id\`, \`g.name\`, \`g.lane_key\` — which is why the grid
         500'd on every load. The real shape: a status carries its own
         \`lane_key\` and \`module_tags\`, hides behind \`visible\`, and a group is
         keyed by \`group_id\` with its title in \`label\`. */
      tq<RowDataPacket[]>(cid, `
        SELECT s.slot_id, s.label, s.owner_role, s.module_tags AS module,
               s.is_terminal, s.lane_key,
               s.group_id, g.label AS group_name, g.sort_order AS group_order,
               s.sort_order
        FROM statuses s
        JOIN status_groups g ON g.group_id = s.group_id
        WHERE s.visible = 1
        ORDER BY g.sort_order, s.sort_order`),
      tq<RowDataPacket[]>(cid, 'SELECT role_key, label FROM roles ORDER BY rank_order, label'),
      allRoutes(cid),
      routingConfigured(cid)
    ]);

    const labelOf = new Map(roles.map(r => [String(r.role_key), String(r.label)]));

    return {
      configured,
      /* The grid's columns, in order, with the divider between the two kinds
         implied by the change of kind. Role labels are the shop's own — a shop
         that renamed Front office to "Service advisor" sees that here. */
      targets: [
        ...ROUTE_ROLES
          .filter(r => labelOf.has(r.key))
          .map(r => ({ kind: 'role', key: r.key, code: r.code, label: labelOf.get(r.key) })),
        ...ROUTE_ASSIGNED.map(a => ({ kind: 'assigned', key: a.key, code: a.code, label: a.label }))
      ],
      statuses,
      routes
    };
  });

  /**
   * Save the grid. One write: the table is replaced inside a transaction, so a
   * save cannot half-apply and leave a status routed to nobody by accident.
   * Zero rows for a status is a legitimate answer and is kept as one.
   */
  app.put('/api/status-routing', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.managePermissions) return reply.code(403).send({ error: 'Not permitted' });
    const cid = ctx.company!.id;

    const b = req.body as { routes?: Array<{ slotId: string; kind: string; key: string }> };
    const incoming = b.routes ?? [];

    /* Only statuses this board carries and only targets that exist — a stale
       tab should not be able to write a route to a deleted role. */
    const [slots, roles] = await Promise.all([
      tq<Array<RowDataPacket & { slot_id: string }>>(cid, 'SELECT slot_id FROM statuses'),
      tq<Array<RowDataPacket & { role_key: string }>>(cid, 'SELECT role_key FROM roles')
    ]);
    const okSlot = new Set(slots.map(s => String(s.slot_id)));
    const okRole = new Set(roles.map(r => String(r.role_key)));
    const okAssigned = new Set(ROUTE_ASSIGNED.map(a => a.key));

    const rows: RouteRow[] = [];
    for (const r of incoming) {
      if (!okSlot.has(String(r.slotId))) continue;
      if (r.kind === 'role' && okRole.has(String(r.key))) {
        rows.push({ slot_id: String(r.slotId), target_kind: 'role', target_key: String(r.key) });
      } else if (r.kind === 'assigned' && okAssigned.has(String(r.key))) {
        rows.push({ slot_id: String(r.slotId), target_kind: 'assigned', target_key: String(r.key) });
      }
    }

    const before = await allRoutes(cid);
    const saved = await saveRoutes(cid, rows);

    const silent = [...okSlot].filter(s => !rows.some(r => r.slot_id === s)).length;

    await audit(cid, actorFrom(req), {
      entity: 'status_routing', action: 'routing_saved', area: 'Permissions',
      label: `Status messages — ${saved} route${saved === 1 ? '' : 's'} set, ` +
        `${silent} status${silent === 1 ? '' : 'es'} messaging nobody`,
      changes: [{ field: 'Routes', from: String(before.length), to: String(saved) }],
      sensitive: true
    });

    return { ok: true, routes: saved, silentStatuses: silent };
  });

  /**
   * Back to what ships. Only for the statuses this board carries — a shop that
   * has added its own statuses keeps them, routed to nobody, which is the
   * honest answer for a status we know nothing about.
   */
  app.post('/api/status-routing/defaults', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.managePermissions) return reply.code(403).send({ error: 'Not permitted' });
    const cid = ctx.company!.id;

    const [slots, roles] = await Promise.all([
      tq<Array<RowDataPacket & { slot_id: string }>>(cid, 'SELECT slot_id FROM statuses'),
      tq<Array<RowDataPacket & { role_key: string }>>(cid, 'SELECT role_key FROM roles')
    ]);
    const okRole = new Set(roles.map(r => String(r.role_key)));

    /* A shop that deleted or renamed a shipped role gets no route to it. */
    const rows = defaultRoutesFor(slots.map(s => String(s.slot_id)))
      .filter(r => r.target_kind !== 'role' || okRole.has(r.target_key));

    const saved = await saveRoutes(cid, rows);

    await audit(cid, actorFrom(req), {
      entity: 'status_routing', action: 'routing_reset', area: 'Permissions',
      label: `Status messages reset to the shipped default — ${saved} routes`,
      sensitive: true
    });

    return { ok: true, routes: saved };
  });
}
