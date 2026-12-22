import { FastifyInstance } from 'fastify';
import { surveysFor } from '../lib/survey';
import { RowDataPacket } from 'mysql2/promise';
import { tq, texec, tqOne } from '../db/tenant';
import { requireCompany } from '../middleware/context';
import { mayReadClients } from '../permissions';
import { auditRead } from '../lib/audit';
import { actorFrom } from './audit';
import { refuseEmail } from '../lib/suppression';
import { referrals, yearTotals } from '../lib/referrals';

/**
 * Clients: wholesale accounts (dealers, hail companies, auctions, fleets),
 * retail customers, and insurance carriers. Wholesale is the one the shop
 * sets up in advance — a car arrives billed to an account that must exist.
 */

const WHOLESALE_TYPES = ['dealer', 'hail', 'auction', 'fleet'] as const;
const KINDS = ['retail', 'wholesale', 'insurance'] as const;

/**
 * Wholesale accounts are set up by the office, not by whoever writes the file:
 * terms and who gets billed are the books' business. Retail customers and
 * carriers stay with anyone who may edit a repair order.
 */
function mayWrite(caps: { admin: boolean; editRepairOrders: boolean; manageWholesaleClients: boolean },
                  kind: string): boolean {
  if (kind === 'wholesale') return caps.admin || caps.manageWholesaleClients;
  return caps.admin || caps.editRepairOrders;
}

export async function registerClients(app: FastifyInstance): Promise<void> {

  app.get('/api/client-types', async () => ({
    kinds: [
      { key: 'wholesale', label: 'Wholesale account' },
      { key: 'insurance', label: 'Insurance carrier' },
      { key: 'retail', label: 'Retail customer' }
    ],
    wholesaleTypes: [
      { key: 'dealer', label: 'Dealership' },
      { key: 'hail', label: 'Hail company' },
      { key: 'auction', label: 'Auction' },
      { key: 'fleet', label: 'Fleet' }
    ],
    terms: ['On delivery', 'Per event', 'Net 15', 'Net 30', 'Net 45', 'Net 60']
  }));

  /** List clients. `kind` filters; `active=all` includes switched-off accounts. */
  app.get('/api/clients', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;

    if (!mayReadClients(ctx.caps)) return reply.code(403).send({ error: 'Not permitted' });

    const q = req.query as { kind?: string; active?: string };
    const where: string[] = [];
    const params: unknown[] = [];

    if (q.kind && (KINDS as readonly string[]).includes(q.kind)) {
      where.push('c.kind = ?');
      params.push(q.kind);
    }
    if (q.active !== 'all') where.push('c.active = 1');

    const rows = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT c.id, c.kind, c.wholesale_type, c.name, c.contact_name, c.phone, c.email,
             c.address, c.city, c.state, c.zip, c.terms, c.is_drp, c.adjuster_desk,
             c.platform_locked, c.active, c.created_at,
             (SELECT COUNT(*) FROM repair_orders r
               WHERE r.client_id = c.id AND r.closed_at IS NULL AND r.voided_at IS NULL) AS open_files,
             (SELECT COUNT(*) FROM repair_orders r
               WHERE r.client_id = c.id AND YEAR(r.opened_at) = YEAR(CURDATE())) AS ytd_files,
             (SELECT f.id FROM referrers f WHERE f.client_id = c.id AND f.active = 1 LIMIT 1) AS referrer_id
      FROM clients c
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY c.kind, c.name`,
      params
    );

    /* The full client list, contact details included — the thing a departing
       manager would want a copy of. Logged hourly per person. Check-in also
       hits this for the wholesale picker, so the entry names the filter. */
    void auditRead(ctx.company!.id, actorFrom(req), {
      entity: 'client_list',
      label: `Client list opened${q.kind ? ' — ' + q.kind : ''}`,
      rows: rows.length
    });

    /* A retail customer's details follow the contact tick. Whoever edits files
       keeps them: their edit form would otherwise save the blanks back. */
    const contact = ctx.caps.viewCustomerContact || ctx.caps.editRepairOrders || ctx.caps.admin;
    return { clients: contact ? rows : rows.map(r => r.kind !== 'retail' ? r
      : { ...r, contact_name: null, phone: null, email: null, address: null, city: null, state: null, zip: null }) };
  });

  app.post('/api/clients', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;

    const b = req.body as {
      kind: string; wholesaleType?: string; name: string; contactName?: string;
      phone?: string; email?: string; address?: string; city?: string; state?: string;
      zip?: string; terms?: string; isDrp?: boolean; adjusterDesk?: string;
    };

    if (!b.name || !b.name.trim()) return reply.code(400).send({ error: 'A name is required.' });
    if (!(KINDS as readonly string[]).includes(b.kind)) {
      return reply.code(400).send({ error: 'Unknown client type.' });
    }
    if (!mayWrite(ctx.caps, b.kind)) {
      return reply.code(403).send({
        error: b.kind === 'wholesale'
          ? 'Only accounting and admin can set up wholesale accounts.'
          : 'Not permitted'
      });
    }
    if (b.kind === 'wholesale' && !(WHOLESALE_TYPES as readonly string[]).includes(b.wholesaleType ?? '')) {
      return reply.code(400).send({ error: 'Pick what kind of wholesale account this is.' });
    }

    const dup = await tqOne<RowDataPacket>(ctx.company!.id,
      'SELECT id FROM clients WHERE kind = ? AND name = ?', [b.kind, b.name.trim()]);
    if (dup) return reply.code(409).send({ error: `“${b.name.trim()}” already exists.` });

    /* An unsubscribed address cannot be entered. Same treatment a duplicate
       reference number gets on a payment: refuse it and say why, rather than
       accept it and never send to it. */
    const refused = await refuseEmail(ctx.company!.id, b.email, 'new client');
    if (refused) return reply.code(409).send({ error: refused, field: 'email' });

    const res = await texec(ctx.company!.id, `
      INSERT INTO clients
        (kind, wholesale_type, name, contact_name, phone, email, address, city, state, zip,
         terms, is_drp, adjuster_desk)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [b.kind, b.kind === 'wholesale' ? b.wholesaleType : null, b.name.trim(),
       b.contactName ?? null, b.phone ?? null, b.email ?? null, b.address ?? null,
       b.city ?? null, b.state ?? null, b.zip ?? null, b.terms ?? null,
       b.isDrp ? 1 : 0, b.adjusterDesk ?? null]
    );

    return { ok: true, id: res.insertId };
  });

  app.patch('/api/clients/:id', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;

    const id = Number((req.params as { id: string }).id);
    const b = req.body as Record<string, unknown>;

    const existing = await tqOne<RowDataPacket & { platform_locked: number; kind: string }>(
      ctx.company!.id, 'SELECT platform_locked, kind FROM clients WHERE id = ?', [id]);
    if (!existing) return reply.code(404).send({ error: 'No such client' });
    if (!mayWrite(ctx.caps, existing.kind)) {
      return reply.code(403).send({
        error: existing.kind === 'wholesale'
          ? 'Only accounting and admin can edit wholesale accounts.'
          : 'Not permitted'
      });
    }
    if (existing.platform_locked === 1 && !ctx.isPlatformOwner) {
      return reply.code(403).send({ error: 'That account is managed by the platform.' });
    }

    const map: Record<string, string> = {
      name: 'name', wholesaleType: 'wholesale_type', contactName: 'contact_name',
      phone: 'phone', email: 'email', address: 'address', city: 'city', state: 'state',
      zip: 'zip', terms: 'terms', adjusterDesk: 'adjuster_desk'
    };

    if (typeof b.email === 'string' && b.email.trim()) {
      const refused = await refuseEmail(ctx.company!.id, b.email as string, 'client edit');
      if (refused) return reply.code(409).send({ error: refused, field: 'email' });
    }

    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, col] of Object.entries(map)) {
      if (b[k] !== undefined) { sets.push(`${col} = ?`); vals.push(b[k]); }
    }
    if (b.isDrp !== undefined) { sets.push('is_drp = ?'); vals.push(b.isDrp ? 1 : 0); }
    if (b.active !== undefined) { sets.push('active = ?'); vals.push(b.active ? 1 : 0); }
    if (!sets.length) return reply.code(400).send({ error: 'Nothing to change' });

    vals.push(id);
    await texec(ctx.company!.id, `UPDATE clients SET ${sets.join(', ')} WHERE id = ?`, vals);
    return { ok: true };
  });

  /** Everything on the board for one client, plus its rolled-up value. */
  app.get('/api/clients/:id/files', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const id = Number((req.params as { id: string }).id);

    if (!mayReadClients(ctx.caps)) return reply.code(403).send({ error: 'Not permitted' });

    const files = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT r.id, r.ro_number, r.amount_cents, r.opened_at, r.closed_at,
             DATEDIFF(COALESCE(r.closed_at, NOW()), r.opened_at) AS days_in_shop,
             s.label AS status_label,
             CONCAT_WS(' ', v.year, v.make, v.model) AS vehicle
      FROM repair_orders r
      LEFT JOIN statuses s ON s.slot_id = r.status_slot
      LEFT JOIN vehicles v ON v.id = r.vehicle_id
      WHERE r.client_id = ?
      ORDER BY (r.closed_at IS NOT NULL), r.opened_at DESC
      LIMIT 60`, [id]);

    const [roll] = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT COALESCE(SUM(amount_cents), 0) AS gross_cents,
             AVG(DATEDIFF(COALESCE(closed_at, NOW()), opened_at)) AS avg_days
      FROM repair_orders
      WHERE client_id = ? AND YEAR(opened_at) = YEAR(CURDATE())`, [id]);

    /* A client who sends us work: the referrals they sent and what they were
       paid this year. The referred customer's record never shows who sent them. */
    const rf = await tqOne<RowDataPacket>(ctx.company!.id, 'SELECT id FROM referrers WHERE client_id = ? AND active = 1 LIMIT 1', [id]);
    let referrer: unknown = null;
    if (rf) {
      const money = !!(ctx.caps.money || ctx.caps.salesManager);
      const list = await referrals(ctx.company!.id, 'l.referrer_id = ?', [Number(rf.id)]);
      const t = await yearTotals(ctx.company!.id, Number(rf.id));
      referrer = {
        id: Number(rf.id),
        sent: list.map(r => ({ leadId: r.lead_id, leadNumber: r.lead_number, customer: r.customer, vehicle: r.vehicle,
          roId: r.ro_id, roNumber: r.ro_number, label: r.state.label, state: r.state.key, feeCents: money ? r.state.feeCents : null })),
        paidThisYearCents: money ? t.paidCents : null
      };
    }

    return {
      referrer,
      /* Owners only; an empty list for everybody else (lib/survey.ts). */
      surveys: await surveysFor(ctx, { clientId: id }),
      files: files.map(f => ctx.caps.money ? f : Object.assign({}, f, { amount_cents: undefined })),
      grossCents: ctx.caps.money ? Number(roll.gross_cents ?? 0) : null,
      avgDays: roll.avg_days === null ? null : Math.round(Number(roll.avg_days) * 10) / 10
    };
  });

  /** Switching an account off hides it from pickers; open files keep working. */
  app.delete('/api/clients/:id', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.admin) return reply.code(403).send({ error: 'Owner only' });

    const id = Number((req.params as { id: string }).id);
    const open = await tqOne<RowDataPacket & { n: number }>(ctx.company!.id,
      'SELECT COUNT(*) AS n FROM repair_orders WHERE client_id = ? AND closed_at IS NULL AND voided_at IS NULL', [id]);

    await texec(ctx.company!.id, 'UPDATE clients SET active = 0 WHERE id = ?', [id]);
    return { ok: true, openFiles: Number(open?.n ?? 0) };
  });
}
