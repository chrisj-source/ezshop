import { FastifyInstance } from 'fastify';
import { RowDataPacket } from 'mysql2/promise';
import { texec, tq, tqOne } from '../db/tenant';
import { Ctx, requireCompany } from '../middleware/context';

/**
 * Texts from customers, for the button beside the Inbox.
 *
 * The Inbox is one person's list, and only the people Admin routes replies to
 * get one. This is the shop's: a reply is new until somebody opens the file or
 * marks it read, and then it is read for everybody. Sixty days back.
 */
const RECENT = 'created_at > DATE_SUB(NOW(), INTERVAL 60 DAY)';

export function mayReadTexts(ctx: Ctx): boolean {
  return ctx.features.has('sms') && ctx.caps.viewCustomerContact;
}

/** Somebody held to their own files sees those files' texts and no others. */
function scope(ctx: Ctx): { sql: string; params: unknown[] } {
  return ctx.caps.seesAllRepairOrders ? { sql: '1 = 1', params: [] }
    : { sql: 'ro_id IN (SELECT a.ro_id FROM ro_assignments a WHERE a.user_id = ?)', params: [ctx.user.id] };
}

/** Conversations with a reply nobody has read. Null for a person with no Texts button. */
export async function unreadTexts(ctx: Ctx): Promise<number | null> {
  if (!mayReadTexts(ctx)) return null;
  const s = scope(ctx);
  const r = await tqOne<RowDataPacket>(ctx.company!.id, `
    SELECT COUNT(DISTINCT COALESCE(CONCAT('r', ro_id), CONCAT('d', destination))) AS n FROM sms_messages
     WHERE direction = 'in' AND read_at IS NULL AND ${RECENT} AND ${s.sql}`, s.params).catch(() => null);
  return Number(r?.n ?? 0);
}

export async function registerTexts(app: FastifyInstance): Promise<void> {
  app.get('/api/texts', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!mayReadTexts(ctx)) return reply.code(403).send({ error: 'Not permitted' });
    const cid = ctx.company!.id;
    const all = (req.query as { filter?: string }).filter === 'all';
    const s = scope(ctx);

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
               WHERE direction = 'in' AND ${RECENT} AND ${s.sql}
               GROUP BY COALESCE(CONCAT('r', ro_id), CONCAT('d', destination))) t
        JOIN sms_messages m ON m.id = t.last_id
        LEFT JOIN repair_orders r ON r.id = m.ro_id
        LEFT JOIN clients c ON c.id = r.client_id
        LEFT JOIN vehicles v ON v.id = r.vehicle_id
       ${all ? '' : 'WHERE t.unread > 0'}
       ORDER BY m.created_at DESC, m.id DESC LIMIT 60`, s.params);

    /* No file: it may be somebody in the leads. */
    const loose = [...new Set(rows.filter(r => !r.ro_id).map(r => String(r.destination)))];
    const leads = loose.length && ctx.caps.viewLeads ? await tq<RowDataPacket[]>(cid, `
      SELECT id, lead_number, CONCAT_WS(' ', first_name, last_name) AS name,
             RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', ''), 10) AS ten
        FROM leads WHERE deleted_at IS NULL AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', ''), 10) IN (?)
       ORDER BY id`, [loose]).catch(() => []) : [];
    const byPhone = new Map(leads.map(l => [String(l.ten), l]));

    return {
      unread: await unreadTexts(ctx),
      items: rows.map(r => {
        const l = r.ro_id ? undefined : byPhone.get(String(r.destination));
        return {
          id: r.id, roId: r.ro_id, roNumber: r.ro_number, vehicle: r.vehicle || null,
          name: r.customer_name || l?.name || null, phone: r.destination,
          leadId: l?.id ?? null, leadNumber: l?.lead_number ?? null,
          body: String(r.body).slice(0, 280), at: r.created_at,
          unread: Number(r.unread), answered: Number(r.answered) === 1
        };
      })
    };
  });

  /** Read or unread, for the whole conversation the message is in. */
  app.post('/api/texts/:id/read', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!mayReadTexts(ctx)) return reply.code(403).send({ error: 'Not permitted' });
    const cid = ctx.company!.id;
    const read = (req.body as { read?: boolean })?.read !== false;
    const s = scope(ctx);
    const m = await tqOne<RowDataPacket>(cid,
      `SELECT id, ro_id, destination FROM sms_messages WHERE id = ? AND direction = 'in' AND ${s.sql}`,
      [Number((req.params as { id: string }).id), ...s.params]);
    if (!m) return reply.code(404).send({ error: 'No such text' });
    if (!read) await texec(cid, 'UPDATE sms_messages SET read_at = NULL WHERE id = ?', [m.id]);
    else if (m.ro_id) await texec(cid, "UPDATE sms_messages SET read_at = NOW() WHERE ro_id = ? AND direction = 'in' AND read_at IS NULL", [m.ro_id]);
    else await texec(cid, "UPDATE sms_messages SET read_at = NOW() WHERE ro_id IS NULL AND destination = ? AND direction = 'in' AND read_at IS NULL", [m.destination]);
    return { ok: true, unread: await unreadTexts(ctx) };
  });
}
