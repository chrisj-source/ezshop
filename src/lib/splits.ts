import { RowDataPacket } from 'mysql2/promise';
import { tq, tqOne, texec } from '../db/tenant';
import { mq } from '../db/master';
import { capsAt } from '../middleware/context';
import { notify } from '../notify';

/**
 * Split sales. A file (and the lead it came from) has a salesperson 1 and
 * optionally 2 and 3, each with a percentage; the three always add to 100.
 *
 * Salesperson 1 is the `sales` assignment, as it always was — every report
 * that reads that slot keeps working. 2 and 3 and the percentages are columns
 * beside it. Each person is paid on their OWN plan, on their share of the
 * base. The drop fee is divided equally between them, each off their own plan. A
 * total-loss amount and a late-promise deduction are split by the percentages.
 */

export interface Split { seq: number; userId: number; pct: number }

export interface SplitInput {
  ownerPct?: number | null;
  sales2UserId?: number | null; sales2Pct?: number | null;
  sales3UserId?: number | null; sales3Pct?: number | null;
}

const pctOf = (v: unknown) => Math.round(Number(v) * 100) / 100;

/** Check a split before it is saved. Returns the error, or null. */
export function splitError(ownerId: number | null, s: SplitInput): string | null {
  const extra = [[s.sales2UserId, s.sales2Pct], [s.sales3UserId, s.sales3Pct]]
    .filter(([u]) => u) as Array<[number, number | null]>;
  if (!extra.length) return null;
  if (!ownerId) return 'Pick salesperson 1 before adding a split.';
  const ids = [ownerId, ...extra.map(([u]) => Number(u))];
  if (new Set(ids).size !== ids.length) return 'The same person is in the split twice.';
  const pcts = [pctOf(s.ownerPct ?? 0), ...extra.map(([, p]) => pctOf(p ?? 0))];
  if (pcts.some(p => !(p > 0))) return 'Every person in a split needs a percentage above 0.';
  const total = Math.round(pcts.reduce((a, b) => a + b, 0) * 100) / 100;
  if (total !== 100) return `The split adds to ${total}%. It has to come to 100%.`;
  return null;
}

/** The columns a split writes, on leads (owner_pct) or repair_orders (sales_pct). */
export function splitColumns(first: 'owner_pct' | 'sales_pct', s: SplitInput): Array<[string, unknown]> {
  const two = s.sales2UserId ? Number(s.sales2UserId) : null;
  const three = s.sales3UserId ? Number(s.sales3UserId) : null;
  const any = two || three;
  return [
    [first, any ? pctOf(s.ownerPct) : null],
    ['sales2_user_id', two], ['sales2_pct', two ? pctOf(s.sales2Pct) : null],
    ['sales3_user_id', three], ['sales3_pct', three ? pctOf(s.sales3Pct) : null]
  ];
}

/** Who shares this file's commission, salesperson 1 first. */
export async function roSplits(companyId: number, roId: number): Promise<Split[]> {
  const r = await tqOne<RowDataPacket>(companyId, `
    SELECT a.user_id AS s1, r.sales_pct, r.sales2_user_id, r.sales2_pct, r.sales3_user_id, r.sales3_pct
    FROM repair_orders r
    LEFT JOIN ro_assignments a ON a.ro_id = r.id AND a.position_key = 'sales'
    WHERE r.id = ?`, [roId]).catch(() => null);
  if (!r || !r.s1) return [];
  const out: Split[] = [{ seq: 1, userId: Number(r.s1), pct: 100 }];
  if (r.sales2_user_id) out.push({ seq: 2, userId: Number(r.sales2_user_id), pct: Number(r.sales2_pct) || 0 });
  if (r.sales3_user_id) out.push({ seq: 3, userId: Number(r.sales3_user_id), pct: Number(r.sales3_pct) || 0 });
  if (out.length > 1) out[0].pct = Number(r.sales_pct) || Math.max(0, 100 - out.slice(1).reduce((a, s) => a + s.pct, 0));
  return out;
}

/** Everyone at the shop who may change pay plans — owner and accounting, as seeded. */
export async function payPlanEditors(companyId: number): Promise<number[]> {
  const members = await mq<Array<RowDataPacket & { user_id: number }>>(
    "SELECT user_id FROM memberships WHERE company_id = ? AND status = 'active'", [companyId]).catch(() => []);
  const out: number[] = [];
  for (const m of members) if ((await capsAt(Number(m.user_id), companyId)).editPayPlans) out.push(Number(m.user_id));
  return out;
}

/**
 * Somebody in a split with no active sales pay plan — a tech put down as
 * salesperson 2. Their share is not paid until a plan exists; owner and
 * accounting are told so they can set one up or fix the split. No amounts.
 */
export async function warnNoPlan(
  companyId: number, ids: number[], where: { roId?: number | null; leadId?: number | null; label: string },
  actorUserId: number
): Promise<void> {
  if (!ids.length) return;
  const rows = await tq<Array<RowDataPacket & { user_id: number; display_name: string; active: number | null }>>(companyId, `
    SELECT s.user_id, s.display_name, p.active FROM staff s
    LEFT JOIN pay_plans p ON p.user_id = s.user_id WHERE s.user_id IN (?)`, [ids]).catch(() => []);
  const missing = ids.filter(id => {
    const r = rows.find(x => Number(x.user_id) === id);
    return !r || !Number(r.active);
  }).map(id => rows.find(x => Number(x.user_id) === id)?.display_name ?? `user ${id}`);
  if (!missing.length) return;
  await notify({
    companyId, event: 'pay.review', roId: where.roId ?? undefined, leadId: where.leadId ?? undefined,
    title: `No sales pay plan — ${where.label}`,
    body: `${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} in the sales split on ${where.label} with no sales pay plan, so ${missing.length === 1 ? 'that share is' : 'those shares are'} not paid. Set up a plan or change the split.`,
    actorUserId, directUserIds: await payPlanEditors(companyId), onlyDirect: true,
    dedupeKey: `noplan:${where.roId ?? 'l' + where.leadId}:${missing.join(',')}`
  }).catch(() => undefined);
}

type Row = Record<string, unknown>;

/**
 * Put the salespeople on lead rows. Once a lead has a file, the file's are the
 * ones shown: they can be changed on the board and that is what gets paid. A
 * file with no salesperson yet shows the lead's. The file's percentages are
 * commission, so they go only to people who can see it.
 */
export async function leadSales(companyId: number, rows: Row[], showPct = true): Promise<void> {
  const ros = [...new Set(rows.map(r => Number(r.ro_id)).filter(Boolean))];
  const files = ros.length ? await tq<RowDataPacket[]>(companyId, `
    SELECT r.id, a.user_id AS s1, r.sales_pct, r.sales2_user_id, r.sales2_pct, r.sales3_user_id, r.sales3_pct
    FROM repair_orders r JOIN ro_assignments a ON a.ro_id = r.id AND a.position_key = 'sales' AND a.user_id IS NOT NULL
    WHERE r.id IN (?)`, [ros]) : [];
  const names = new Map((await tq<RowDataPacket[]>(companyId, 'SELECT user_id, display_name FROM staff')).map(s => [Number(s.user_id), s.display_name]));
  const by = new Map(files.map(x => [Number(x.id), x]));
  for (const l of rows) {
    const x = by.get(Number(l.ro_id));
    if (x) {
      l.owner_user_id = x.s1; l.owner_pct = showPct ? x.sales_pct : null;
      l.sales2_user_id = x.sales2_user_id; l.sales2_pct = showPct ? x.sales2_pct : null;
      l.sales3_user_id = x.sales3_user_id; l.sales3_pct = showPct ? x.sales3_pct : null;
    }
    for (const [k, id] of [['owner_name', l.owner_user_id], ['sales2_name', l.sales2_user_id], ['sales3_name', l.sales3_user_id]] as const) {
      l[k] = id ? names.get(Number(id)) ?? null : null;
    }
  }
}

/** Is this person one of the lead's salespeople? */
export const onLead = (l: Row, userId: number): boolean =>
  [l.owner_user_id, l.sales2_user_id, l.sales3_user_id].some(u => Number(u) === userId);

/** Salespeople changed on a lead that already has a file: the file gets the same ones. The caller re-settles pay. */
export async function salesToFile(companyId: number, roId: number, ownerId: number | null, s: SplitInput, actor: { id: number; name: string }): Promise<void> {
  const ids = [ownerId, s.sales2UserId, s.sales3UserId].filter(Boolean).map(Number);
  const staff = ids.length ? await tq<RowDataPacket[]>(companyId, 'SELECT user_id, display_name FROM staff WHERE user_id IN (?)', [ids]) : [];
  const name = (id: number) => staff.find(x => Number(x.user_id) === id)?.display_name ?? null;
  await texec(companyId, `
    INSERT INTO ro_assignments (ro_id, position_key, user_id, display_name, assigned_by) VALUES (?, 'sales', ?, ?, ?)
    ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), display_name = VALUES(display_name), assigned_by = VALUES(assigned_by), assigned_at = NOW()`,
    [roId, ownerId, ownerId ? name(ownerId) : null, actor.id]);
  const cols = splitColumns('sales_pct', s);
  await texec(companyId, `UPDATE repair_orders SET ${cols.map(([c]) => c + ' = ?').join(', ')} WHERE id = ?`, [...cols.map(([, v]) => v), roId]);
  await texec(companyId, `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
    [roId, ids.length ? `Sales changed on the lead: ${ids.map(i => name(i) ?? 'somebody').join(', ')}.` : 'Salesperson removed on the lead.', actor.id, actor.name]);
}

/** Tell somebody they were put on a lead or a file as a second or third salesperson. */
export async function tellAdded(companyId: number, ids: number[], where: { roId?: number; leadId?: number; label: string }, actor: { id: number; name: string }): Promise<void> {
  if (!ids.length) return;
  await notify({ companyId, event: where.roId ? 'assign.file' : 'lead.chase', roId: where.roId, leadId: where.leadId,
    title: `You are a salesperson on ${where.label}`, body: `${actor.name} added you.`,
    actorUserId: actor.id, directUserIds: ids, onlyDirect: true, appOnly: true,
    dedupeKey: `sales2:${where.roId ?? 'l' + where.leadId}:${ids.join(',')}:${Date.now()}` }).catch(() => undefined);
}

/**
 * A lead's owner becomes the file's salesperson when the file has none and
 * the owner is set up for sales pay, or somebody put a second salesperson on the lead — the field rep who wrote it, the car drops,
 * they are the sales rep. The split comes across with them.
 */
export async function salesFromLead(companyId: number, leadId: number, roId: number, actor: { id: number; name: string }): Promise<boolean> {
  const lead = await tqOne<RowDataPacket>(companyId, `
    SELECT l.lead_number, l.owner_user_id, l.owner_pct, l.sales2_user_id, l.sales2_pct, l.sales3_user_id, l.sales3_pct,
           s.display_name, p.active
    FROM leads l LEFT JOIN staff s ON s.user_id = l.owner_user_id
    LEFT JOIN pay_plans p ON p.user_id = l.owner_user_id WHERE l.id = ?`, [leadId]).catch(() => null);
  if (!lead?.owner_user_id) return false;
  const others = [lead.sales2_user_id, lead.sales3_user_id].filter(Boolean).map(Number);
  if (!Number(lead.active) && !others.length) return false;
  const has = await tqOne<RowDataPacket>(companyId,
    `SELECT a.user_id, r.sales2_user_id, r.sales3_user_id FROM ro_assignments a JOIN repair_orders r ON r.id = a.ro_id
     WHERE a.ro_id = ? AND a.position_key = 'sales' AND a.user_id IS NOT NULL`, [roId]);
  /* The same salesperson already on the file, with no split there: the lead's split still comes across. */
  if (has && !(others.length && Number(has.user_id) === Number(lead.owner_user_id) && !has.sales2_user_id && !has.sales3_user_id)) return false;
  if (has && await tqOne<RowDataPacket>(companyId, "SELECT id FROM commission_lines WHERE ro_id = ? AND kind = 'commission' AND paid_at IS NOT NULL LIMIT 1", [roId])) return false;
  await texec(companyId, `
    INSERT INTO ro_assignments (ro_id, position_key, user_id, display_name, assigned_by) VALUES (?, 'sales', ?, ?, ?)
    ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), display_name = VALUES(display_name), assigned_by = VALUES(assigned_by), assigned_at = NOW()`,
    [roId, lead.owner_user_id, lead.display_name ?? null, actor.id]);
  await texec(companyId, `
    UPDATE repair_orders SET sales_pct = ?, sales2_user_id = ?, sales2_pct = ?, sales3_user_id = ?, sales3_pct = ? WHERE id = ?`,
    [lead.owner_pct, lead.sales2_user_id, lead.sales2_pct, lead.sales3_user_id, lead.sales3_pct, roId]);
  await texec(companyId,
    `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
    [roId, `Salesperson set to ${lead.display_name ?? 'the lead owner'} from lead ${lead.lead_number}` +
      (others.length ? ', with the lead\u2019s split.' : '.'), actor.id, actor.name]);
  await warnNoPlan(companyId, Number(lead.active) ? others : [Number(lead.owner_user_id), ...others], { roId, label: `lead ${lead.lead_number}` }, actor.id);
  return true;
}
