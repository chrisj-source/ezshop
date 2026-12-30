import { FastifyInstance } from 'fastify';
import { RowDataPacket } from 'mysql2/promise';
import { texec, tq, tqOne } from '../db/tenant';
import { Ctx, requireCompany } from '../middleware/context';
import { Caps } from '../permissions';
import { accessAt, everywhere, idAt, Place, placeIn, placesFor } from '../lib/places';
import { fileForNumber, leadForNumber, openFileFor } from '../lib/sms';

/**
 * Texts from customers, for the button beside the Inbox.
 *
 * The Inbox is one person's list, and only the people Admin routes replies to
 * get one. This is the shop's: a reply is new until somebody opens the file or
 * marks it read, and then it is read for everybody. Sixty days back.
 *
 * Every location of the account where this person works and may read texts, whichever
 * one they are signed in to. Each is held to their own permissions there.
 */
const RECENT = 'created_at > DATE_SUB(NOW(), INTERVAL 60 DAY)';
/** A file moved to another location took its texts along. The ones left here are not shown twice. */
const HERE = 'NOT EXISTS (SELECT 1 FROM repair_orders mv WHERE mv.id = sms_messages.ro_id AND mv.moved_to_company_id IS NOT NULL)';

interface TextPlace extends Place { caps: Caps }

export async function textPlaces(ctx: Ctx): Promise<TextPlace[]> {
  const all = await Promise.all((await placesFor(ctx)).map(async p => {
    const a = await accessAt(ctx, p).catch(() => null);
    return a && a.features.has('sms') && a.caps.viewCustomerContact ? { ...p, caps: a.caps } : null;
  }));
  return all.filter((p): p is TextPlace => !!p);
}

/** Somebody held to their own files sees those files' texts and no others. */
function scope(ctx: Ctx, p: TextPlace): { sql: string; params: unknown[] } {
  return p.caps.seesAllRepairOrders ? { sql: '1 = 1', params: [] }
    : { sql: 'ro_id IN (SELECT a.ro_id FROM ro_assignments a WHERE a.user_id = ?)', params: [ctx.user.id] };
}

/** Conversations with a reply nobody has read. Null for a person with no Texts button. */
export async function unreadTexts(ctx: Ctx): Promise<number | null> {
  const places = await textPlaces(ctx);
  return places.length ? countIn(ctx, places) : null;
}

async function countIn(ctx: Ctx, places: TextPlace[]): Promise<number> {
  const each = await Promise.all(places.map(async p => {
    const s = scope(ctx, p);
    const r = await tqOne<RowDataPacket>(p.cid, `
      SELECT COUNT(DISTINCT COALESCE(CONCAT('r', ro_id), CONCAT('d', destination))) AS n FROM sms_messages
       WHERE direction = 'in' AND read_at IS NULL AND ${RECENT} AND ${HERE} AND ${s.sql}`, s.params).catch(() => null);
    return Number(r?.n ?? 0);
  }));
  return each.reduce((a, n) => a + n, 0);
}

/** One location's conversations, newest first. */
async function listAt(ctx: Ctx, p: TextPlace, all: boolean, places: TextPlace[]) {
  const cid = p.cid;
  const s = scope(ctx, p);

  /* One row per conversation: the file, or the number when there is no file. */
  const rows = await tq<RowDataPacket[]>(cid, `
    SELECT m.id, m.ro_id, m.destination, m.body, m.created_at, t.unread,
           r.ro_number, c.name AS customer_name, CONCAT_WS(' ', v.year, v.make, v.model) AS vehicle,
           EXISTS (SELECT 1 FROM sms_messages o
                    WHERE (o.created_at > m.created_at OR (o.created_at = m.created_at AND o.id > m.id)) AND o.direction = 'out' AND o.trigger_key IS NULL AND o.state NOT IN ('refused','failed')
                      AND (o.ro_id = m.ro_id OR (m.ro_id IS NULL AND o.destination = m.destination))) AS answered
      /* By when it was sent: a reply brought in from Twilio later has a newer id than it should. */
      FROM (SELECT CAST(SUBSTRING_INDEX(GROUP_CONCAT(id ORDER BY created_at DESC, id DESC), ',', 1) AS UNSIGNED) AS last_id,
                   SUM(read_at IS NULL) AS unread FROM sms_messages
             WHERE direction = 'in' AND ${RECENT} AND ${HERE} AND ${s.sql}
             GROUP BY COALESCE(CONCAT('r', ro_id), CONCAT('d', destination))) t
      JOIN sms_messages m ON m.id = t.last_id
      LEFT JOIN repair_orders r ON r.id = m.ro_id
      LEFT JOIN clients c ON c.id = r.client_id
      LEFT JOIN vehicles v ON v.id = r.vehicle_id
     ${all ? '' : 'WHERE t.unread > 0'}
     ORDER BY m.created_at DESC, m.id DESC LIMIT 60`, s.params);

  /* Kept without a file: one may match the number now, or it is somebody in the leads. */
  const found = new Map<string, Found>();
  for (const dest of new Set(rows.filter(r => !r.ro_id).map(r => String(r.destination)))) {
    found.set(dest, await find(p, dest, places));
  }

  return rows.map(r => {
    const f = r.ro_id ? undefined : found.get(String(r.destination));
    /* Where it opens, which for a car that is at another location is that location. */
    const at = f?.at ?? p;
    return {
      id: idAt(p, r.id), shopId: at.name === null ? null : at.cid, shopName: p.name,
      roId: r.ro_id ?? f?.roId ?? null, roNumber: r.ro_number ?? f?.roNumber ?? null, vehicle: r.vehicle || f?.vehicle || null,
      name: r.customer_name || f?.name || null, phone: r.destination,
      leadId: f?.leadId ?? null, leadNumber: f?.leadNumber ?? null,
      body: String(r.body).slice(0, 280), at: r.created_at, loose: !r.ro_id,
      unread: Number(r.unread), answered: Number(r.answered) === 1
    };
  });
}

interface Found { at: TextPlace; roId?: number; roNumber?: string; vehicle?: string | null; name?: string | null; leadId?: number; leadNumber?: string }

/** The file or lead for a number: at this location, then an open file at another one they may read. */
async function find(p: TextPlace, dest: string, places: TextPlace[]): Promise<Found> {
  const file = async (at: TextPlace, id: number | null): Promise<Found | null> => {
    if (!id || !at.caps.seesAllRepairOrders) return null;
    const r = await tqOne<RowDataPacket>(at.cid, `
      SELECT r.ro_number, c.name, CONCAT_WS(' ', v.year, v.make, v.model) AS vehicle FROM repair_orders r
        LEFT JOIN clients c ON c.id = r.client_id LEFT JOIN vehicles v ON v.id = r.vehicle_id WHERE r.id = ?`, [id]);
    return r ? { at, roId: id, roNumber: String(r.ro_number), vehicle: r.vehicle || null, name: r.name } : null;
  };
  const here = await file(p, await fileForNumber(p.cid, dest));
  if (here) return here;
  const lead = p.caps.viewLeads ? await leadForNumber(p.cid, dest) : null;
  if (lead) return { at: p, leadId: lead.id, leadNumber: lead.number, name: lead.name };
  for (const o of places) {
    const there = o.cid === p.cid ? null : await openFileFor(o.cid, dest).then(id => file(o, id)).catch(() => null);
    if (there) return there;
  }
  return { at: p };
}

export async function registerTexts(app: FastifyInstance): Promise<void> {
  app.get('/api/texts', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const places = await textPlaces(ctx);
    if (!places.length) return reply.code(403).send({ error: 'Not permitted' });
    const all = (req.query as { filter?: string }).filter === 'all';
    const items = (await everywhere(places, p => listAt(ctx, p, all, places), [])).flat();
    if (places.length > 1) items.sort((a, b) => new Date(String(b.at)).getTime() - new Date(String(a.at)).getTime());
    return { unread: await countIn(ctx, places), items: items.slice(0, 60) };
  });

  /** Read or unread, for the whole conversation the message is in. */
  app.post('/api/texts/:id/read', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const places = await textPlaces(ctx);
    if (!places.length) return reply.code(403).send({ error: 'Not permitted' });
    const at = placeIn(places, (req.params as { id: string }).id);
    if (!at) return reply.code(404).send({ error: 'No such text' });
    const cid = at.p.cid;
    const read = (req.body as { read?: boolean })?.read !== false;
    const s = scope(ctx, at.p);
    const m = await tqOne<RowDataPacket>(cid,
      `SELECT id, ro_id, destination FROM sms_messages WHERE id = ? AND direction = 'in' AND ${s.sql}`,
      [at.id, ...s.params]);
    if (!m) return reply.code(404).send({ error: 'No such text' });
    if (!read) await texec(cid, 'UPDATE sms_messages SET read_at = NULL WHERE id = ?', [m.id]);
    else if (m.ro_id) await texec(cid, "UPDATE sms_messages SET read_at = NOW() WHERE ro_id = ? AND direction = 'in' AND read_at IS NULL", [m.ro_id]);
    else await texec(cid, "UPDATE sms_messages SET read_at = NOW() WHERE ro_id IS NULL AND destination = ? AND direction = 'in' AND read_at IS NULL", [m.destination]);
    return { ok: true, unread: await countIn(ctx, places) };
  });
}
