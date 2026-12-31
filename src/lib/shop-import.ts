import fs from 'node:fs/promises';
import path from 'node:path';
import { Connection, RowDataPacket } from 'mysql2/promise';
import { adminConnection, mexec, mq, mqOne } from '../db/master';
import { forgetTenant } from '../db/tenant';
import { enqueueDerivative } from '../queue';
import { audit } from './audit';
import { absolutePath } from './storage';

/**
 * Copy everything one shop has done into another shop that already exists.
 *
 * The source is only read. The target keeps its own setup (texting, roles,
 * hours, wording, web form) and gains the source's records. Each record gets a
 * new id, kept in `shop_import_map`, and every link is followed through that
 * map. All rows go in one transaction, and the totals are compared before it
 * commits: a run either brings everything or changes nothing.
 *
 * Nothing here sends. Rows are written straight to the tables, so no text,
 * email or notification goes out because a record was copied.
 */

interface Plan {
  table: string;
  /** Has its own auto id, so it goes through the map. */
  id?: boolean;
  /** column -> the table it points at. */
  refs?: Record<string, string>;
  /** Only rows whose parent (a column in `refs`) was brought in THIS run. */
  parent?: string;
  /** With `parent`: also when the parent matched a record that was already here. */
  parentMatched?: boolean;
  /** SQL giving the id of the same record at the target, or NULL. `s` is the source row. */
  match?: string;
  where?: string;
  set?: Record<string, string>;
  /** Unsigned bigint columns that are not links to a tenant row. */
  plain?: string[];
  onDuplicate?: string;
}

const lower = (c: string) => `LOWER(TRIM(COALESCE(${c}, '')))`;
const digits = (c: string) => `RIGHT(REGEXP_REPLACE(COALESCE(${c}, ''), '[^0-9]', ''), 10)`;

function plans(from: string, to: string, src: number, dst: number): Plan[] {
  const ref = (table: string, col: string) =>
    `(SELECT r.new_id FROM ${to}.shop_import_map r WHERE r.source_company_id = ${src} AND r.table_name = '${table}' AND r.old_id = ${col})`;
  /* Files sit under the shop's own folder. An older key that does not is put
     under this shop's folder too, so neither shop can delete the other's. */
  const key = (c: string) => `CASE WHEN s.${c} IS NULL OR s.${c} = '' THEN s.${c}
    WHEN s.${c} LIKE '${src}/%' THEN CONCAT('${dst}', SUBSTRING(s.${c}, ${String(src).length + 1}))
    ELSE CONCAT('${dst}/from-${src}/', s.${c}) END`;
  const ro = { ro_id: 'repair_orders' };
  const roChild = (table: string, more: Partial<Plan> = {}): Plan =>
    ({ table, parent: 'ro_id', ...more, refs: { ...ro, ...more.refs } });

  return [
    /* ---- people and accounts: matched, never written over */
    { table: 'clients', id: true, match: `SELECT MIN(t.id) FROM ${to}.clients t
        WHERE t.kind = s.kind AND ${lower('t.name')} = ${lower('s.name')} AND (s.kind <> 'retail'
          OR (${digits('s.phone')} <> '' AND ${digits('t.phone')} = ${digits('s.phone')})
          OR (${lower('s.email')} <> '' AND ${lower('t.email')} = ${lower('s.email')}))` },
    { table: 'vehicles', id: true, refs: { client_id: 'clients' }, match: `SELECT MIN(t.id) FROM ${to}.vehicles t
        WHERE LENGTH(TRIM(COALESCE(s.vin, ''))) >= 11 AND t.vin = s.vin AND t.client_id = ${ref('clients', 's.client_id')}` },
    { table: 'vendors', id: true, match: `SELECT MIN(t.id) FROM ${to}.vendors t
        WHERE ${lower('t.name')} = ${lower('s.name')} AND t.deleted_at IS NULL AND s.deleted_at IS NULL` },
    { table: 'referrers', id: true, refs: { client_id: 'clients' }, match: `SELECT MIN(t.id) FROM ${to}.referrers t
        WHERE t.kind = s.kind AND ${lower('t.name')} = ${lower('s.name')}
          AND ((COALESCE(s.phone, '') <> '' AND t.phone = s.phone) OR (${lower('s.email')} <> '' AND ${lower('t.email')} = ${lower('s.email')}))` },

    /* ---- files and everything on them */
    { table: 'repair_orders', id: true,
      refs: { client_id: 'clients', vehicle_id: 'vehicles', insurer_client_id: 'clients', web_request_id: 'funnel_requests' }, plain: ['moved_to_company_id'],
      set: { ro_number: 'COALESCE(m.new_number, s.ro_number)' } },
    roChild('ro_end_fees'),
    roChild('ro_voids', { id: true }),
    roChild('ro_assignments'),
    roChild('ro_status_history', { id: true }),
    roChild('ro_notes', { id: true }),
    roChild('ro_promises', { id: true }),
    roChild('documents', { id: true, refs: { version_of: 'documents' }, set: { storage_key: key('storage_key'), thumb_key: key('thumb_key') } }),
    roChild('supplements', { id: true }),
    roChild('sublets', { id: true, refs: { bill_line_id: 'vendor_bill_lines' } }),
    roChild('parts_lines', { id: true, refs: { supplement_id: 'supplements', vendor_id: 'vendors', bill_line_id: 'vendor_bill_lines' } }),
    /* A bill already there (another car on it came across earlier) gains the line. */
    { table: 'vendor_bills', id: true, refs: { vendor_id: 'vendors' }, match: `SELECT MIN(t.id) FROM ${to}.vendor_bills t
        WHERE s.voided_at IS NULL AND t.voided_at IS NULL AND t.vendor_id = ${ref('vendors', 's.vendor_id')} AND UPPER(t.bill_no) = UPPER(s.bill_no)` },
    /* No parent on purpose: a second car off a bill already sent has to bring its own line. */
    { table: 'vendor_bill_lines', id: true, refs: { bill_id: 'vendor_bills', ro_id: 'repair_orders' } },
    roChild('ro_triggers'),
    roChild('ro_labour'),
    roChild('ro_flag_entries', { id: true, set: { backfill_key: `IF(s.backfill_key IS NULL, NULL, LEFT(CONCAT('i', ${src}, ':', s.backfill_key), 80))` } }),
    roChild('ro_profit'),
    roChild('ro_payments', { id: true, plain: ['invoice_id'] }),
    roChild('ro_mentions', { id: true, refs: { note_id: 'ro_notes', cleared_note_id: 'ro_notes' } }),

    /* ---- leads */
    { table: 'leads', id: true,
      refs: { ro_id: 'repair_orders', referrer_id: 'referrers', contract_doc_id: 'lead_documents', appointment_id: 'appointments' }, plain: ['moved_to_company_id'],
      set: { lead_number: 'COALESCE(m.new_number, s.lead_number)' } },
    { table: 'work_order_drafts', refs: { lead_id: 'leads' }, parent: 'lead_id', set: { write_key: 'NULL' } },
    { table: 'lead_events', id: true, refs: { lead_id: 'leads' }, parent: 'lead_id' },
    { table: 'lead_documents', id: true, refs: { lead_id: 'leads', ro_document_id: 'documents' }, parent: 'lead_id', set: { storage_key: key('storage_key'), thumb_key: key('thumb_key') } },
    { table: 'lead_callbacks', id: true, refs: { lead_id: 'leads' }, parent: 'lead_id' },
    { table: 'referral_payouts', id: true, refs: { lead_id: 'leads', referrer_id: 'referrers', ro_id: 'repair_orders' }, parent: 'lead_id' },

    /* ---- schedule and website requests. The Google event stays the source's. */
    { table: 'appointments', id: true, refs: { ro_id: 'repair_orders', lead_id: 'leads' },
      /* Off in a copy, or both shops would ask the customer. A move switches it back on, in transfer.ts. */
      set: { gcal_event_id: 'NULL', remind_1d: '0' } },
    { table: 'employee_time_off', id: true, match: `SELECT MIN(t.id) FROM ${to}.employee_time_off t
        WHERE t.user_id = s.user_id AND t.starts_on = s.starts_on AND t.ends_on = s.ends_on AND t.start_time <=> s.start_time
          AND (t.cancelled_at IS NULL) = (s.cancelled_at IS NULL)` },
    { table: 'funnel_requests', id: true,
      refs: { appointment_id: 'appointments', lead_id: 'leads', client_id: 'clients', ro_id: 'repair_orders', consent_id: 'consents' } },

    /* ---- pay, as history: what was paid stays paid */
    { table: 'commission_runs', id: true },
    roChild('commission_lines', { id: true, refs: { run_id: 'commission_runs', supersedes_id: 'commission_lines' } }),
    roChild('commission_reviews', { id: true, refs: { paid_line_id: 'commission_lines', line_id: 'commission_lines' } }),
    { table: 'payroll_runs', id: true, match: `SELECT MIN(t.id) FROM ${to}.payroll_runs t WHERE t.period_end = s.period_end` },
    { table: 'payroll_run_people', refs: { run_id: 'payroll_runs' }, parent: 'run_id', parentMatched: true,
      onDuplicate: 'salary_cents = salary_cents + VALUES(salary_cents), cars = cars + VALUES(cars), hours = hours + VALUES(hours), total_cents = total_cents + VALUES(total_cents)' },
    { table: 'payroll_run_cars', refs: { run_id: 'payroll_runs', ro_id: 'repair_orders' }, parent: 'run_id', parentMatched: true },

    /* ---- messages, consent and estimate imports */
    { table: 'sms_messages', id: true, refs: ro, match: `SELECT MIN(t.id) FROM ${to}.sms_messages t WHERE s.twilio_sid IS NOT NULL AND t.twilio_sid = s.twilio_sid` },
    { table: 'vehicle_returns', id: true, parent: 'ro_id',
      refs: { ro_id: 'repair_orders', document_id: 'documents', review_sms_id: 'sms_messages' } },
    /* The key that stops a second press belongs to the shop that took the signature. */
    { table: 'work_orders', id: true, set: { sign_key: 'NULL' },
      refs: { ro_id: 'repair_orders', lead_id: 'leads', lead_document_id: 'lead_documents', document_id: 'documents' } },
    /* Whole shops only: a car stays with the shop that owns it, and so does who has it. See picks(). */
    { table: 'rental_cars', id: true, match: `SELECT MIN(t.id) FROM ${to}.rental_cars t WHERE t.car_no = s.car_no AND t.plate = s.plate` },
    { table: 'rentals', id: true, set: { sign_key: 'NULL', storage_key: key('storage_key') },
      refs: { car_id: 'rental_cars', ro_id: 'repair_orders', lead_id: 'leads' } },
    { table: 'consents', id: true, refs: { funnel_request_id: 'funnel_requests', ro_id: 'repair_orders', lead_id: 'leads', appointment_id: 'appointments' } },
    { table: 'suppression_hits', id: true },
    { table: 'ems_imports', id: true, refs: { matched_ro_id: 'repair_orders' }, set: { storage_key: key('storage_key') } },
    { table: 'ems_import_lines', id: true, refs: { import_id: 'ems_imports' }, parent: 'import_id' },
    { table: 'ems_import_changes', id: true, refs: { import_id: 'ems_imports', ro_id: 'repair_orders' }, parent: 'import_id' },

    /* ---- history. Only lines about a record that came across; the source's
       own setup changes and sign-ins stay in its log. */
    { table: 'audit_log', id: true, refs: ro,
      where: `(${ref('repair_orders', 's.ro_id')} IS NOT NULL OR (s.entity = 'lead' AND ${ref('leads', 's.entity_id')} IS NOT NULL)
        OR (s.entity = 'client' AND ${ref('clients', 's.entity_id')} IS NOT NULL) OR (s.entity = 'referrer' AND ${ref('referrers', 's.entity_id')} IS NOT NULL))`,
      set: { entity_id: `CASE s.entity WHEN 'lead' THEN ${ref('leads', 's.entity_id')} WHEN 'client' THEN ${ref('clients', 's.entity_id')}
        WHEN 'ro' THEN ${ref('repair_orders', 's.entity_id')} WHEN 'repair_order' THEN ${ref('repair_orders', 's.entity_id')}
        WHEN 'document' THEN ${ref('documents', 's.entity_id')} WHEN 'part' THEN ${ref('parts_lines', 's.entity_id')}
        WHEN 'payment' THEN ${ref('ro_payments', 's.entity_id')} WHEN 'referrer' THEN ${ref('referrers', 's.entity_id')} ELSE NULL END` } }
  ];
}

/** Handled by hand below. */
const SPECIAL = ['status_groups', 'lanes', 'statuses', 'sms_templates', 'positions', 'staff', 'staff_positions', 'staff_pay_plans',
  'pay_plans', 'pay_plan_deductions', 'sales_overrides', 'sales_override_people', 'staff_sms', 'suppressions', 'external_invoices', 'roles', 'role_caps'];

/** How the target works, which is its own, or scratch data. Left alone on purpose. */
const LEFT = ['shop_settings', 'shop_hours', 'shop_closures', 'shop_holiday_prefs', 'status_routes', 'sms_reply_routing',
  'notification_groups', 'notification_group_members', 'notification_subscriptions', 'notify_groups', 'notify_group_members',
  'notifications', 'notification_deliveries', 'lead_lanes', 'teams', 'team_members', 'calendar_connections', 'funnel_settings',
  'funnel_domains', 'funnel_hours', 'funnel_blocks', 'funnel_fields', 'funnel_emails', 'funnel_consent', 'document_pages',
  'retention_runs', 'shop_import_map', 'accounting_batches'];

export interface Shop { id: number; name: string; status: string; db: string; host: string; version: number }

export async function shop(id: number): Promise<Shop> {
  const r = await mqOne<RowDataPacket>(`SELECT c.id, c.name, c.status, d.db_name, d.db_host, d.db_port, d.schema_version
    FROM companies c JOIN company_databases d ON d.company_id = c.id WHERE c.id = ?`, [id]);
  if (!r) throw new Error('No such shop.');
  if (!/^[a-z0-9_]+$/i.test(String(r.db_name))) throw new Error('That shop has an unusable database name.');
  return { id: Number(r.id), name: String(r.name), status: String(r.status), db: '`' + r.db_name + '`',
    host: `${r.db_host}:${r.db_port}`, version: Number(r.schema_version) };
}

export async function rows(c: Connection, sql: string, params: unknown[] = []): Promise<RowDataPacket[]> {
  const [r] = await c.query<RowDataPacket[]>(sql, params as never);
  return r;
}
const bare = (db: string) => db.replace(/`/g, '');
export const money = (cents: unknown) => (Number(cents ?? 0) < 0 ? '-$' : '$') +
  (Math.abs(Number(cents ?? 0)) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** "RO 1, 2, 3 and 4 more" */
const some = (list: RowDataPacket[], n = 12) => 'RO ' + list.slice(0, n).map(r => r.ro_number).join(', ') + (list.length > n ? ` and ${list.length - n} more` : '');

/** Columns in both copies that can be written. */
async function columns(c: Connection, a: Shop, b: Shop, table: string): Promise<string[]> {
  return (await rows(c, `SELECT x.COLUMN_NAME AS c FROM information_schema.COLUMNS x
      JOIN information_schema.COLUMNS y ON y.TABLE_SCHEMA = ? AND y.TABLE_NAME = x.TABLE_NAME AND y.COLUMN_NAME = x.COLUMN_NAME
     WHERE x.TABLE_SCHEMA = ? AND x.TABLE_NAME = ? AND COALESCE(x.GENERATION_EXPRESSION, '') = '' AND COALESCE(y.GENERATION_EXPRESSION, '') = ''
     ORDER BY x.ORDINAL_POSITION`, [bare(b.db), bare(a.db), table])).map(r => String(r.c));
}

/* ----------------------------------------------------------------- check */

/**
 * Anything the copy does not know about. A later migration that adds a table,
 * or a link to another record, must be added to the plan above: without this
 * it would be left behind, or point at the wrong file, and nobody would know.
 */
export async function unknowns(c: Connection, a: Shop, b: Shop): Promise<string[]> {
  const list = plans(a.db, b.db, a.id, b.id), out: string[] = [];
  const known = new Set([...list.map(p => p.table), ...SPECIAL, ...LEFT]);
  const cols = await rows(c, `SELECT x.TABLE_NAME AS t, x.COLUMN_NAME AS c, x.COLUMN_TYPE AS y, z.COLUMN_NAME IS NOT NULL AS there
    FROM information_schema.COLUMNS x
    JOIN information_schema.TABLES k ON k.TABLE_SCHEMA = x.TABLE_SCHEMA AND k.TABLE_NAME = x.TABLE_NAME AND k.TABLE_TYPE = 'BASE TABLE'
    LEFT JOIN information_schema.COLUMNS z ON z.TABLE_SCHEMA = ? AND z.TABLE_NAME = x.TABLE_NAME AND z.COLUMN_NAME = x.COLUMN_NAME
    WHERE x.TABLE_SCHEMA = ?`, [bare(b.db), bare(a.db)]);
  for (const t of new Set(cols.map(r => String(r.t)))) {
    if (!known.has(t)) { out.push(`table ${t}`); continue; }
    if (LEFT.includes(t)) continue;
    const p = list.find(x => x.table === t);
    for (const r of cols.filter(x => x.t === t)) {
      const col = String(r.c);
      if (!Number(r.there)) out.push(`${t}.${col} is missing at ${b.name}`);
      else if (p && /^bigint.*unsigned/i.test(String(r.y)) && col !== 'id' && !/(user_id|_by)$/.test(col)
        && !p.refs?.[col] && !p.set?.[col] && !p.plain?.includes(col)) out.push(`${t}.${col}`);
    }
  }
  return out;
}

export interface ImportCheck {
  source: { id: number; name: string }; target: { id: number; name: string };
  /** Reasons it will not run. */
  stop: string[];
  /** Things to know first. */
  notes: string[];
  counts: Array<{ label: string; value: string }>;
  people: string[];
}

const notYet = (to: string, src: number, table: string) =>
  `NOT EXISTS (SELECT 1 FROM ${to}.shop_import_map z WHERE z.source_company_id = ${src} AND z.table_name = '${table}' AND z.old_id = s.id)`;

/** What would happen. Reads only. */
export async function checkImport(fromId: number, toId: number): Promise<ImportCheck> {
  if (fromId === toId) throw new Error('Pick a different shop.');
  const a = await shop(fromId), b = await shop(toId);
  const out: ImportCheck = { source: { id: a.id, name: a.name }, target: { id: b.id, name: b.name }, stop: [], notes: [], counts: [], people: [] };
  if (a.host !== b.host) out.stop.push('The two shops are on different database servers.');
  if (b.status === 'closed') out.stop.push(`${b.name} is closed.`);
  if (a.version !== b.version) out.stop.push('The two shops are on different database versions. Run npm run migrate on the server first.');
  if (out.stop.length) return out;

  const c = await adminConnection();
  try {
    if (!(await rows(c, "SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'shop_import_map'", [bare(b.db)])).length) {
      out.stop.push('The database is not up to date. Run npm run migrate on the server first.');
      return out;
    }
    const odd = await unknowns(c, a, b);
    if (odd.length) {
      out.stop.push(`The two databases do not line up: ${odd.slice(0, 8).join(', ')}${odd.length > 8 ? ` and ${odd.length - 8} more` : ''}. ` +
        'Run npm run schema-audit on the server. If it still says this, the copy needs updating.');
      return out;
    }

    const fresh = (t: string) => notYet(b.db, a.id, t);
    const count = async (t: string, w = '1') => Number((await rows(c, `SELECT COUNT(*) AS n FROM ${a.db}.${t} s WHERE ${w}`))[0].n);
    const add = (label: string, v: number | string) => out.counts.push({ label, value: typeof v === 'number' ? v.toLocaleString('en-US') : v });

    const [f] = await rows(c, `SELECT COUNT(*) AS n, COALESCE(SUM(s.closed_at IS NULL AND s.voided_at IS NULL), 0) AS open,
        COALESCE(SUM(s.amount_cents), 0) AS amount, COALESCE(SUM(s.paid_cents), 0) AS paid
      FROM ${a.db}.repair_orders s WHERE ${fresh('repair_orders')}`);
    const match = plans(a.db, b.db, a.id, b.id).find(p => p.table === 'clients')!.match;
    const [cl] = await rows(c, `SELECT COUNT(*) AS n, COUNT(x.hit) AS matched FROM (SELECT (${match}) AS hit
      FROM ${a.db}.clients s WHERE ${fresh('clients')}) x`);
    add('Files', Number(f.n)); add('Files still open', Number(f.open));
    add('Total of those files', money(f.amount)); add('Paid on them', money(f.paid));
    add('Customers and accounts', Number(cl.n)); add(`Already at ${b.name}`, Number(cl.matched));
    add('Leads', await count('leads', fresh('leads')));
    add('Photos and documents', await count('documents', `s.deleted_at IS NULL AND ${fresh('documents')}
      AND EXISTS (SELECT 1 FROM ${a.db}.repair_orders p WHERE p.id = s.ro_id AND ${fresh('repair_orders').replace('= s.id', '= p.id')})`));
    add('Appointments', await count('appointments', fresh('appointments')));
    add('Texts', await count('sms_messages', fresh('sms_messages')));
    add('Payroll runs', await count('payroll_runs', fresh('payroll_runs')));
    add('STOP and unsubscribe entries', await count('suppressions', 's.released_at IS NULL'));

    /* One payroll week that one shop has paid and the other has not cannot be
       both. Somebody has to finish or remove one first. */
    const clash = await rows(c, `SELECT DATE_FORMAT(s.period_end, '%b %e, %Y') AS d FROM ${a.db}.payroll_runs s
      JOIN ${b.db}.payroll_runs t ON t.period_end = s.period_end WHERE (s.paid_at IS NULL) <> (t.paid_at IS NULL) AND ${fresh('payroll_runs')}`);
    if (clash.length) out.stop.push(`The payroll week ending ${clash.map(r => r.d).join(', ')} is marked paid at one shop and not the other. Mark it paid at both, or at neither, first.`);

    const dup = await rows(c, `SELECT s.ro_number FROM ${a.db}.repair_orders s JOIN ${a.db}.vehicles v ON v.id = s.vehicle_id
      WHERE LENGTH(COALESCE(v.vin, '')) >= 11 AND s.voided_at IS NULL AND ${fresh('repair_orders')}
        AND EXISTS (SELECT 1 FROM ${b.db}.repair_orders t JOIN ${b.db}.vehicles w ON w.id = t.vehicle_id WHERE w.vin = v.vin AND t.voided_at IS NULL)`);
    if (dup.length) out.notes.push(`${dup.length} ${dup.length === 1 ? 'car has a file' : 'cars have a file'} at both shops: ${some(dup)}. ` +
      'Both files will be here and both will count in the numbers. If one is a repeat, void it.');
    const taken = Number((await rows(c, `SELECT COUNT(*) AS n FROM ${a.db}.repair_orders s JOIN ${b.db}.repair_orders t ON t.ro_number = s.ro_number WHERE ${fresh('repair_orders')}`))[0].n);
    if (taken) out.notes.push(`${taken} RO ${taken === 1 ? 'number is' : 'numbers are'} already used at ${b.name}. ${taken === 1 ? 'That file gets' : 'Those files get'} -2 on the end, with a note saying what the number was.`);
    const hidden = await rows(c, `SELECT t.label, COUNT(*) AS n FROM ${a.db}.repair_orders s JOIN ${b.db}.statuses t ON t.slot_id = s.status_slot
      WHERE s.closed_at IS NULL AND s.voided_at IS NULL AND t.visible = 0 AND ${fresh('repair_orders')} GROUP BY t.slot_id, t.label`);
    if (hidden.length) out.notes.push(`Open files are in statuses that are hidden at ${b.name}: ${hidden.map(r => `${r.label} (${r.n})`).join(', ')}.`);

    const [owed] = await rows(c, `SELECT COALESCE(SUM(s.amount_cents), 0) AS cents, COUNT(*) AS n FROM ${a.db}.commission_lines s WHERE s.paid_at IS NULL AND ${fresh('commission_lines')}`);
    const [late] = await rows(c, `SELECT COUNT(*) AS n, COALESCE(SUM(s.cost_cents), 0) AS cents FROM ${a.db}.ro_flag_entries s
      WHERE s.counts_at > COALESCE((SELECT MAX(cutoff_at) FROM ${a.db}.payroll_runs WHERE paid_at IS NOT NULL), '1970-01-01')
        AND s.counts_at <= (SELECT MAX(cutoff_at) FROM ${b.db}.payroll_runs WHERE paid_at IS NOT NULL) AND ${fresh('ro_flag_entries')}`);
    if (Number(late.n)) out.notes.push(`${money(late.cents)} of flagged work at ${a.name} is not paid there yet but falls in weeks ${b.name} has already paid. Pay it at ${a.name}.`);
    if (Number(f.n)) out.notes.push((Number(owed.n) ? `${money(owed.cents)} of sales pay is still owed at ${a.name}. ` : '') +
      'Pay that is still owed will show as owed at both shops, so pay it at one shop only.');
    if (Number(f.open)) out.notes.push(`Open files will be open at both shops. Work them at ${b.name} only. A status change can text the customer, so changing it at both can text them twice.`);

    const before = await mqOne<RowDataPacket>("SELECT finished_at FROM shop_imports WHERE source_company_id = ? AND target_company_id = ? AND state = 'done' AND kind = 'shop' ORDER BY id DESC LIMIT 1", [a.id, b.id]);
    if (before) {
      const ch = await rows(c, `SELECT s.ro_number FROM ${a.db}.repair_orders s
        JOIN ${b.db}.shop_import_map z ON z.source_company_id = ? AND z.table_name = 'repair_orders' AND z.old_id = s.id
        JOIN ${b.db}.repair_orders t ON t.id = z.new_id
        WHERE s.updated_at > (SELECT i.started_at FROM ${'`' + (process.env.MASTER_DB ?? 'easyshop_master') + '`'}.shop_imports i WHERE i.id = z.import_id) ORDER BY s.updated_at DESC`, [a.id]);
      out.notes.push('This shop was copied before. Only records added since then will come across.' + (ch.length ?
        ` ${ch.length} ${ch.length === 1 ? 'file that is already here was' : 'files that are already here were'} changed at ${a.name} afterwards, and those changes will not come: ${some(ch)}.` : ''));
    }
    out.people = (await missingPeople(a.id, b.id)).map(p => `${p.name} (${String(p.role).replace(/_/g, ' ')})`);
  } finally { await c.end(); }
  return out;
}

async function missingPeople(fromId: number, toId: number): Promise<RowDataPacket[]> {
  return mq<RowDataPacket[]>(`
    SELECT m.user_id, u.name, m.role, m.position_key FROM memberships m JOIN users u ON u.id = m.user_id
     WHERE m.company_id = ? AND m.status = 'active' AND u.status = 'active'
       AND NOT EXISTS (SELECT 1 FROM memberships t WHERE t.user_id = m.user_id AND t.company_id = ?) ORDER BY u.name`, [fromId, toId]);
}

/* ----------------------------------------------------------------- files */

/**
 * The same file under this shop's folder. A hard link where the disk allows
 * it, so nothing is stored twice; either shop can then delete its own name for
 * it and the other still has it.
 */
async function link(from: string, to: string): Promise<'ok' | 'missing'> {
  const a = absolutePath(from), b = absolutePath(to);
  const st = await fs.stat(a).catch(() => null);
  if (!st) return (await fs.stat(b).catch(() => null)) ? 'ok' : 'missing';
  if (st.isDirectory()) {
    for (const f of await fs.readdir(a)) await link(path.posix.join(from, f), path.posix.join(to, f));
    return 'ok';
  }
  await fs.mkdir(path.dirname(b), { recursive: true });
  try { await fs.link(a, b); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return 'ok';
    const tmp = `${b}.part`;
    await fs.copyFile(a, tmp);
    await fs.rename(tmp, b);
  }
  return 'ok';
}

/** The same rule as `key` in the plan. */
function movedKey(key: string, src: number, dst: number): string {
  return key.startsWith(`${src}/`) ? `${dst}/${key.slice(String(src).length + 1)}` : `${dst}/from-${src}/${key}`;
}

export async function bringFiles(c: Connection, a: Shop, b: Shop, sel?: Selection): Promise<{ files: number; missing: number }> {
  const only = (col: string, ids?: number[]) => ids ? `WHERE ${col} IN (${inList(ids)})` : '';
  const ro = only('ro_id', sel?.ros), lead = only('lead_id', sel?.leads);
  const keys = (await rows(c, `
    SELECT storage_key AS k FROM ${a.db}.documents ${ro} UNION SELECT thumb_key FROM ${a.db}.documents ${ro}
    UNION SELECT storage_key FROM ${a.db}.lead_documents ${lead} UNION SELECT thumb_key FROM ${a.db}.lead_documents ${lead}
    UNION SELECT storage_key FROM ${a.db}.ems_imports ${only('matched_ro_id', sel?.ros)}
    ${sel ? '' : `UNION SELECT storage_key FROM ${a.db}.rentals`}`)).map(r => String(r.k ?? '')).filter(Boolean);
  let missing = 0, next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < keys.length) {
      const k = keys[next++];
      if (await link(k, movedKey(k, a.id, b.id)) === 'missing') missing++;
    }
  }));
  return { files: keys.length - missing, missing };
}

/** Some of a shop's records instead of all of them. See lib/transfer.ts. */
export interface Selection {
  ros: number[]; leads: number[]; clients: number[];
  /** Everybody named on them. */
  users: number[];
  /** Ten-digit phones and lowercased emails of the customers. */
  phones: string[]; emails: string[];
}
export const inList = (ids: number[]): string => ids.map(Number).join(', ') || '0';

/**
 * Which rows of each table a selection takes. A table that hangs off a parent
 * follows it and needs no line here. Any other table missing from this list is
 * left where it is: payroll runs, time off and the like belong to the shop.
 */
function picks(from: string, sel: Selection, c: Connection): Record<string, string> {
  const ros = inList(sel.ros), leads = inList(sel.leads), clients = inList(sel.clients);
  const phones = sel.phones.length ? c.escape(sel.phones) : "''";
  return {
    clients: `s.id IN (${clients})`,
    vehicles: `(s.client_id IN (${clients}) AND NOT EXISTS (SELECT 1 FROM ${from}.repair_orders r WHERE r.vehicle_id = s.id AND r.id NOT IN (${ros}))
      OR s.id IN (SELECT vehicle_id FROM ${from}.repair_orders WHERE id IN (${ros})))`,
    vendors: `(s.id IN (SELECT vendor_id FROM ${from}.parts_lines WHERE ro_id IN (${ros}))
      OR s.id IN (SELECT vb.vendor_id FROM ${from}.vendor_bills vb JOIN ${from}.vendor_bill_lines vl ON vl.bill_id = vb.id WHERE vl.ro_id IN (${ros})))`,
    vendor_bills: `s.id IN (SELECT bill_id FROM ${from}.vendor_bill_lines WHERE ro_id IN (${ros}))`,
    vendor_bill_lines: `s.ro_id IN (${ros})`,
    referrers: `(s.client_id IN (${clients}) OR s.id IN (SELECT referrer_id FROM ${from}.leads WHERE id IN (${leads})))`,
    repair_orders: `s.id IN (${ros})`,
    leads: `s.id IN (${leads})`,
    appointments: `(s.ro_id IN (${ros}) OR s.lead_id IN (${leads}))`,
    funnel_requests: `(s.ro_id IN (${ros}) OR s.lead_id IN (${leads}))`,
    sms_messages: `(s.ro_id IN (${ros}) OR (s.ro_id IS NULL AND s.destination IN (${phones})))`,
    consents: `(s.ro_id IN (${ros}) OR s.lead_id IN (${leads}) OR (s.ro_id IS NULL AND s.lead_id IS NULL AND s.channel = 'sms' AND s.destination IN (${phones})))`,
    work_orders: `(s.ro_id IN (${ros}) OR s.lead_id IN (${leads}))`,
    rental_cars: '0', rentals: '0',
    ems_imports: `s.matched_ro_id IN (${ros})`,
    audit_log: `(s.ro_id IN (${ros}) OR (s.entity IN ('ro', 'repair_order') AND s.entity_id IN (${ros})) OR (s.entity = 'lead' AND s.entity_id IN (${leads}))
      OR (s.entity = 'client' AND s.entity_id IN (${clients})))`
  };
}

/* ------------------------------------------------------------------- run */

export const LOCK = 'easyshop_shop_import';

/** Start it and come back. The screen asks `importsFor` how it is going. */
export async function startImport(fromId: number, toId: number, opts: { people: boolean }, actor: { id: number; name: string },
  onError: (e: unknown) => void): Promise<{ id: number; done: Promise<void> }> {
  const c = await adminConnection();
  let id = 0, a: Shop, b: Shop;
  try {
    const [got] = await rows(c, 'SELECT GET_LOCK(?, 0) AS ok', [LOCK]);
    if (Number(got.ok) !== 1) throw new Error('Another copy is running. Wait for it to finish.');
    const check = await checkImport(fromId, toId);
    if (check.stop.length) throw new Error(check.stop.join(' '));
    a = await shop(fromId); b = await shop(toId);
    id = (await mexec("INSERT INTO shop_imports (source_company_id, target_company_id, step, started_by) VALUES (?, ?, 'Copying photos and documents', ?)",
      [a.id, b.id, actor.id])).insertId;
  } catch (e) { await c.end(); throw e; }
  const done = run(c, id, a, b, opts, actor).catch(async e => {
    onError(e);
    await mexec("UPDATE shop_imports SET state = 'failed', error = ?, step = NULL, finished_at = NOW() WHERE id = ?",
      [String((e as Error).message).slice(0, 500), id]).catch(() => undefined);
  }).finally(() => c.end().catch(() => undefined));
  return { id, done };
}

/** A record that first came from the shop it is going back to is that shop's own record. */
function cameFrom(a: Shop, b: Shop, p: Plan): string {
  return `COALESCE((SELECT MIN(r.old_id) FROM ${a.db}.shop_import_map r JOIN ${b.db}.${p.table} t ON t.id = r.old_id
    WHERE r.source_company_id = ${b.id} AND r.table_name = '${p.table}' AND r.new_id = s.id AND r.is_new = 1), (${p.match}))`;
}

/**
 * Write the records at the target, all in one transaction. With `sel`, only
 * those. `before` and `after` run inside it, so what they do is kept or undone
 * with the rest.
 */
export async function copyRecords(c: Connection, id: number, a: Shop, b: Shop, people: boolean, sel?: Selection,
  before?: () => Promise<void>, after?: (result: Record<string, unknown>) => Promise<void>): Promise<Record<string, unknown>> {
  const pick = sel ? picks(a.db, sel, c) : null;
  /* `1` when everything is wanted; a selection takes nothing it does not name. */
  const wanted = (p: Plan) => pick ? pick[p.table] ?? (p.parent ? '1' : '0') : '1';
  const list = plans(a.db, b.db, a.id, b.id).filter(p => wanted(p) !== '0');
  const cols = new Map<string, string[]>();
  for (const t of [...list.map(p => p.table), ...SPECIAL]) cols.set(t, await columns(c, a, b, t));

  /* Ids are set aside first, so a file written at this shop during the copy
     gets a number past them. ALTER commits, so it is before the transaction. */
  const offset = new Map<string, number>();
  for (const p of list.filter(x => x.id)) {
    const [m] = await rows(c, `SELECT (SELECT COALESCE(MAX(id), 0) FROM ${b.db}.${p.table}) AS t, (SELECT COALESCE(MAX(id), 0) FROM ${a.db}.${p.table}) AS s`);
    offset.set(p.table, Number(m.t) + 100);
    await c.query(`ALTER TABLE ${b.db}.${p.table} AUTO_INCREMENT = ${Number(m.t) + 100 + Number(m.s) + 1000}`);
  }

  const map = `${b.db}.shop_import_map`;
  const result: Record<string, unknown> = {};
  const bringParent = (p: Plan) => p.parent
    ? `EXISTS (SELECT 1 FROM ${map} q WHERE q.source_company_id = ${a.id} AND q.table_name = '${p.refs![p.parent]}' AND q.old_id = s.${p.parent} AND q.import_id = ${id}${p.parentMatched ? '' : ' AND q.is_new = 1'})`
    : '1';

  /* Links are all worked out from the map, so the order tables go in does not
     matter and two records may point at each other. */
  await c.query('SET SESSION foreign_key_checks = 0');
  await c.beginTransaction();
  try {
    if (before) await before();
    for (const p of list.filter(x => x.id)) {
      await c.query(`INSERT INTO ${map} (source_company_id, table_name, old_id, new_id, import_id, is_new)
        SELECT ${a.id}, '${p.table}', x.id, COALESCE(x.hit, x.id + ${offset.get(p.table)}), ${id}, x.hit IS NULL FROM (
          SELECT s.id, ${p.match ? `(${sel ? cameFrom(a, b, p) : p.match})` : 'NULL'} AS hit FROM ${a.db}.${p.table} s
           WHERE ${notYet(b.db, a.id, p.table)} AND ${bringParent(p)} AND ${p.where ?? '1'} AND ${wanted(p)}) x`);
    }
    result.renumbered = { files: await numberFiles(c, a, b, id), leads: await numberLeads(c, a, b, id) };

    await setup(c, a, b, cols, people, sel);

    for (const p of list) {
      const names = cols.get(p.table)!;
      const read = names.map(n => {
        if (p.set?.[n]) return p.set[n];
        if (n === 'id' && p.id) return 'm.new_id';
        const r = p.refs?.[n];
        return r ? `(SELECT r.new_id FROM ${map} r WHERE r.source_company_id = ${a.id} AND r.table_name = '${r}' AND r.old_id = s.${n})` : `s.\`${n}\``;
      });
      await c.query(`INSERT INTO ${b.db}.${p.table} (${names.map(n => `\`${n}\``).join(', ')})
        SELECT ${read.join(', ')} FROM ${a.db}.${p.table} s ${p.id
          ? `JOIN ${map} m ON m.source_company_id = ${a.id} AND m.table_name = '${p.table}' AND m.old_id = s.id AND m.import_id = ${id} AND m.is_new = 1`
          : `WHERE ${bringParent(p)} AND ${p.where ?? '1'} AND ${wanted(p)}`}
        ${p.onDuplicate ? `ON DUPLICATE KEY UPDATE ${p.onDuplicate.replace(/(\w+) = \1 \+/g, `$1 = ${p.table}.$1 +`)}` : ''}`);
    }

    /* A payroll week both shops ran is one run here, holding both. */
    await c.query(`UPDATE ${b.db}.payroll_runs t
      JOIN ${map} m ON m.source_company_id = ${a.id} AND m.table_name = 'payroll_runs' AND m.new_id = t.id AND m.import_id = ${id} AND m.is_new = 0
      JOIN ${a.db}.payroll_runs s ON s.id = m.old_id
      SET t.total_cents = t.total_cents + s.total_cents,
          t.people = (SELECT COUNT(*) FROM ${b.db}.payroll_run_people pp WHERE pp.run_id = t.id)`);

    await carryNumbers(c, a, b, id);
    result.totals = await compare(c, a, b, id);
    result.customers = (await rows(c, `SELECT COALESCE(SUM(is_new), 0) AS added, COALESCE(SUM(is_new = 0), 0) AS matched FROM ${map} WHERE import_id = ? AND table_name = 'clients'`, [id]))[0];
    if (after) await after(result);
    await c.commit();
  } catch (e) {
    await c.rollback();
    throw e;
  } finally {
    await c.query('SET SESSION foreign_key_checks = 1').catch(() => undefined);
  }
  return result;
}

/** Thumbnails the source had not made yet are made here. */
export async function queueThumbs(c: Connection, b: Shop, id: number): Promise<void> {
  const waiting = await rows(c, `SELECT t.id FROM ${b.db}.documents t JOIN ${b.db}.shop_import_map m ON m.table_name = 'documents' AND m.new_id = t.id AND m.import_id = ?
    WHERE t.thumb_state = 'pending' AND t.deleted_at IS NULL`, [id]);
  for (const d of waiting) if (!await enqueueDerivative({ companyId: b.id, documentId: Number(d.id) })) break;
}

async function run(c: Connection, id: number, a: Shop, b: Shop, opts: { people: boolean }, actor: { id: number; name: string }): Promise<void> {
  const step = (s: string) => mexec('UPDATE shop_imports SET step = ? WHERE id = ?', [s, id]);
  await bringFiles(c, a, b);
  await step('Copying records');

  const result = await copyRecords(c, id, a, b, opts.people);
  const map = `${b.db}.shop_import_map`;

  /* The records are in. What follows can be repeated, and a failure in it must
     not read as a failed copy. */
  const after: string[] = [];
  await step('Finishing photos and people').catch(() => undefined);
  try {
    /* Again, for anything uploaded or converted while the first pass ran. */
    result.files = await bringFiles(c, a, b);
    await queueThumbs(c, b, id);
  } catch (e) { after.push(`Some photos did not copy: ${(e as Error).message}`); }
  if (opts.people) {
    try { result.people = await joinPeople(a, b); } catch (e) { after.push(`People were not given access: ${(e as Error).message}`); }
  }
  if (after.length) result.after = after;
  forgetTenant(b.id);

  const files = (result.totals as Array<{ value: string }>)[0].value;
  await audit(b.id, { user: actor, source: 'group' }, { entity: 'settings', action: 'shop_copied_in', area: 'Access', sensitive: true,
    label: `${files} files copied in from ${a.name}`.slice(0, 190), detail: { importId: id, fromId: a.id, ...result } }).catch(() => undefined);
  await audit(a.id, { user: actor, source: 'group' }, { entity: 'settings', action: 'shop_copied_out', area: 'Access', sensitive: true,
    label: `${files} files copied to ${b.name}`.slice(0, 190), detail: { importId: id, toId: b.id } }).catch(() => undefined);
  await mexec("UPDATE shop_imports SET state = 'done', step = NULL, result = ?, finished_at = NOW() WHERE id = ?", [JSON.stringify(result), id]);
}

/** A number already used here gets -2, -3 and so on. */
async function numberFiles(c: Connection, a: Shop, b: Shop, id: number): Promise<number> {
  const mine = `JOIN ${b.db}.shop_import_map m ON m.source_company_id = ${a.id} AND m.table_name = 'repair_orders' AND m.old_id = s.id AND m.import_id = ${id}`;
  const used = new Set((await rows(c, `SELECT ro_number AS n FROM ${b.db}.repair_orders UNION ALL SELECT s.ro_number FROM ${a.db}.repair_orders s ${mine}`))
    .map(r => String(r.n).toLowerCase()));
  const hits = await rows(c, `SELECT s.id, s.ro_number FROM ${a.db}.repair_orders s ${mine} JOIN ${b.db}.repair_orders t ON t.ro_number = s.ro_number`);
  for (const h of hits) {
    const base = String(h.ro_number).slice(0, 28);
    let n = 2;
    while (used.has(`${base}-${n}`.toLowerCase())) n++;
    used.add(`${base}-${n}`.toLowerCase());
    await c.query(`UPDATE ${b.db}.shop_import_map SET new_number = ? WHERE source_company_id = ? AND table_name = 'repair_orders' AND old_id = ?`, [`${base}-${n}`, a.id, h.id]);
  }
  return hits.length;
}

/**
 * Both shops count leads from L00001, so a clash takes the next number free in
 * both. So does a number of any other shape: the next new lead is numbered from
 * the highest one here, and one that does not read as a number would break that.
 */
async function numberLeads(c: Connection, a: Shop, b: Shop, id: number): Promise<number> {
  const top = async (db: string) => Number((await rows(c, `SELECT COALESCE(MAX(CAST(SUBSTRING(lead_number, 2) AS UNSIGNED)), 0) AS n FROM ${db}.leads WHERE lead_number REGEXP '^L[0-9]{1,9}$'`))[0].n);
  let n = Math.max(await top(a.db), await top(b.db));
  const hits = await rows(c, `SELECT s.id FROM ${a.db}.leads s
    JOIN ${b.db}.shop_import_map m ON m.source_company_id = ? AND m.table_name = 'leads' AND m.old_id = s.id AND m.import_id = ?
    WHERE s.lead_number NOT REGEXP '^L[0-9]{1,9}$' OR EXISTS (SELECT 1 FROM ${b.db}.leads t WHERE t.lead_number = s.lead_number) ORDER BY s.id`, [a.id, id]);
  for (const h of hits) {
    await c.query(`UPDATE ${b.db}.shop_import_map SET new_number = ? WHERE source_company_id = ? AND table_name = 'leads' AND old_id = ?`,
      ['L' + String(++n).padStart(5, '0'), a.id, h.id]);
  }
  return hits.length;
}

/** Say on the record what its number used to be. */
async function carryNumbers(c: Connection, a: Shop, b: Shop, id: number): Promise<void> {
  const where = (t: string) => `m.source_company_id = ${a.id} AND m.table_name = '${t}' AND m.import_id = ${id} AND m.new_number IS NOT NULL`;
  await c.query(`INSERT INTO ${b.db}.ro_notes (ro_id, kind, body, user_name) SELECT m.new_id, 'auto', CONCAT('This was RO ', s.ro_number, ' at ', ?, '.'), 'Easy Shop'
    FROM ${b.db}.shop_import_map m JOIN ${a.db}.repair_orders s ON s.id = m.old_id WHERE ${where('repair_orders')}`, [a.name]);
  await c.query(`INSERT INTO ${b.db}.lead_events (lead_id, kind, body, user_name) SELECT m.new_id, 'auto', CONCAT('This was lead ', s.lead_number, ' at ', ?, '.'), 'Easy Shop'
    FROM ${b.db}.shop_import_map m JOIN ${a.db}.leads s ON s.id = m.old_id WHERE ${where('leads')}`, [a.name]);
}

/** Statuses and trades the files need, people's pay setup, and the block list. */
async function setup(c: Connection, a: Shop, b: Shop, cols: Map<string, string[]>, people: boolean, sel?: Selection): Promise<void> {
  /* With a selection, only what those files use and the people named on them. */
  const ros = sel ? inList(sel.ros) : '', users = sel ? inList(sel.users) : '';
  const mine = sel ? `s.user_id IN (${users})` : '1';
  const copy = async (t: string, where = '1', set: Record<string, string> = {}) => {
    const names = cols.get(t)!;
    await c.query(`INSERT IGNORE INTO ${b.db}.${t} (${names.map(n => `\`${n}\``).join(', ')})
      SELECT ${names.map(n => set[n] ?? `s.\`${n}\``).join(', ')} FROM ${a.db}.${t} s WHERE ${where}`);
  };
  const lacks = (t: string, on: string) => `NOT EXISTS (SELECT 1 FROM ${b.db}.${t} t WHERE ${on})`;

  const slots = (await rows(c, `SELECT x.slot_id FROM ${a.db}.statuses x WHERE ${lacks('statuses', 't.slot_id = x.slot_id')}
    AND (${sel ? '0' : 'x.is_custom = 1'} OR EXISTS (SELECT 1 FROM ${a.db}.repair_orders r WHERE (r.status_slot = x.slot_id OR r.suspended_from = x.slot_id)${sel ? ` AND r.id IN (${ros})` : ''})
      OR x.slot_id IN (SELECT to_slot FROM ${a.db}.ro_status_history${sel ? ` WHERE ro_id IN (${ros})` : ''}))`)).map(r => c.escape(String(r.slot_id))).join(', ');
  if (slots) {
    await copy('status_groups', `s.group_id IN (SELECT group_id FROM ${a.db}.statuses WHERE slot_id IN (${slots}))`);
    await copy('lanes', `s.lane_key IN (SELECT lane_key FROM ${a.db}.statuses WHERE slot_id IN (${slots}))`);
    await copy('statuses', `s.slot_id IN (${slots})`);
    /* Its text comes switched off: this shop decides what it sends. */
    await copy('sms_templates', `s.slot_id IN (${slots})`, { enabled: '0' });
  }
  await copy('positions', sel ? `s.position_key IN (SELECT position_key FROM ${a.db}.staff WHERE user_id IN (${users}) UNION SELECT position_key FROM ${a.db}.staff_positions WHERE user_id IN (${users})
    UNION SELECT position_key FROM ${a.db}.ro_labour WHERE ro_id IN (${ros}) UNION SELECT position_key FROM ${a.db}.ro_assignments WHERE ro_id IN (${ros}))` : '1');

  /* Pay setup only where this shop has none for that person. The parts that
     hang off a person go first, while "has none" can still be asked. */
  await copy('staff_positions', `${mine} AND ${lacks('staff', 't.user_id = s.user_id')}`);
  await copy('pay_plan_deductions', `${mine} AND ${lacks('pay_plans', 't.user_id = s.user_id')}`);
  await copy('pay_plans', mine);
  /* Who gets an override is each shop's own setting, so one file does not bring it. */
  if (!sel) {
    await copy('sales_override_people', lacks('sales_overrides', 't.user_id = s.manager_user_id'));
    await copy('sales_overrides');
  }
  const planned = (await rows(c, `SELECT DISTINCT user_id FROM ${b.db}.staff_pay_plans`)).map(r => Number(r.user_id));
  await copy('staff_pay_plans', `${mine} AND s.user_id NOT IN (${planned.join(', ') || '0'})`);
  if (!sel) await copy('staff_sms');
  /* Somebody not given access here is still named on their old work. */
  const here = (await mq<RowDataPacket[]>("SELECT user_id FROM memberships WHERE company_id = ? AND status = 'active'", [b.id])).map(r => Number(r.user_id));
  if (people) here.push(...(await missingPeople(a.id, b.id)).map(p => Number(p.user_id)));
  await copy('staff', mine, { active: `IF(s.user_id IN (${here.join(', ') || '0'}), s.active, 0)` });

  /* Blocked at either shop is blocked here, unless the customer came back to
     this shop after the block. */
  const again = 'VALUES(released_at) IS NULL AND suppressions.released_at < VALUES(created_at)';
  await c.query(`INSERT INTO ${b.db}.suppressions (channel, destination, reason, source, note, created_at, created_ip, released_at, released_ip)
    SELECT s.channel, s.destination, s.reason, s.source, s.note, s.created_at, s.created_ip, s.released_at, s.released_ip FROM ${a.db}.suppressions s
    WHERE ${sel ? `(s.channel = 'sms' AND s.destination IN (${sel.phones.length ? c.escape(sel.phones) : "''"})) OR (s.channel = 'email' AND s.destination IN (${sel.emails.length ? c.escape(sel.emails) : "''"}))` : '1'}
    ON DUPLICATE KEY UPDATE
      reason = IF(${again}, VALUES(reason), suppressions.reason),
      source = IF(${again}, VALUES(source), suppressions.source),
      released_ip = IF(${again}, NULL, suppressions.released_ip),
      released_at = IF(${again}, NULL, suppressions.released_at)`);
  await copy('external_invoices', sel ? `s.ro_id IN (${ros})` : '1', { ro_id:
    `(SELECT r.new_id FROM ${b.db}.shop_import_map r WHERE r.source_company_id = ${a.id} AND r.table_name = 'repair_orders' AND r.old_id = s.ro_id)` });
}

/** The same sums at both shops. Any difference undoes the copy. */
async function compare(c: Connection, a: Shop, b: Shop, id: number): Promise<Array<{ label: string; value: string }>> {
  const sums: Array<[string, string, string, boolean]> = [
    ['Files', 'repair_orders', 'COUNT(*)', false], ['Total of the files', 'repair_orders', 'SUM(amount_cents)', true],
    ['Paid on the files', 'repair_orders', 'SUM(paid_cents)', true], ['Payments', 'ro_payments', 'SUM(IF(voided_at IS NULL, amount_cents, 0))', true],
    ['Flagged hours', 'ro_flag_entries', 'SUM(hours)', false], ['Flagged pay', 'ro_flag_entries', 'SUM(cost_cents)', true],
    ['Labor cost', 'ro_labour', 'SUM(cost_cents)', true], ['Profit', 'ro_profit', 'SUM(profit_cents)', true],
    ['Sales pay already paid', 'commission_lines', 'SUM(IF(paid_at IS NOT NULL, amount_cents, 0))', true],
    ['Sales pay still owed', 'commission_lines', 'SUM(IF(paid_at IS NULL, amount_cents, 0))', true],
    ['Part lines', 'parts_lines', 'COUNT(*)', false], ['Photos and documents', 'documents', 'COUNT(*)', false],
    ['Notes', 'ro_notes', 'COUNT(*)', false], ['Leads', 'leads', 'COUNT(*)', false]
  ];
  const out: Array<{ label: string; value: string }> = [];
  for (const [label, table, sum, cash] of sums) {
    const parent = table === 'leads' ? 'leads' : 'repair_orders', idCol = table === parent ? 'id' : 'ro_id';
    const ask = async (db: string, side: string) => Number((await rows(c, `SELECT COALESCE(${sum}, 0) AS n FROM ${db}.${table}
      WHERE ${idCol} IN (SELECT ${side} FROM ${b.db}.shop_import_map WHERE source_company_id = ${a.id} AND table_name = '${parent}' AND import_id = ${id} AND is_new = 1)`))[0].n);
    const was = await ask(a.db, 'old_id');
    let now = await ask(b.db, 'new_id');
    /* The line saying what the number used to be is the only thing added. */
    if (table === 'ro_notes') now -= Number((await rows(c, `SELECT COUNT(*) AS n FROM ${b.db}.shop_import_map WHERE source_company_id = ? AND table_name = 'repair_orders' AND import_id = ? AND new_number IS NOT NULL`, [a.id, id]))[0].n);
    if (Math.abs(was - now) > 0.001) throw new Error(`${label} did not match (${was} at ${a.name}, ${now} copied). Nothing was changed. Try again when nobody is working in ${a.name}.`);
    out.push({ label, value: cash ? money(now) : now.toLocaleString('en-US') });
  }
  return out;
}

/** The source's people, with the same roles. Somebody already here is left as they are. */
async function joinPeople(a: Shop, b: Shop): Promise<number> {
  const list = await missingPeople(a.id, b.id);
  if (!list.length) return 0;
  const ids = list.map(p => Number(p.user_id));
  /* A role this shop lacks comes first, or they would arrive with no permissions. */
  const held = (await mq<RowDataPacket[]>('SELECT DISTINCT role_key FROM membership_roles WHERE company_id = ? AND user_id IN (?)', [a.id, ids])).map(r => String(r.role_key));
  if (held.length) {
    const c = await adminConnection();
    try {
      const has = new Set((await rows(c, `SELECT role_key FROM ${b.db}.roles`)).map(r => String(r.role_key)));
      const missing = held.filter(k => !has.has(k));
      if (missing.length) for (const t of ['roles', 'role_caps']) {
        const names = (await columns(c, a, b, t)).map(n => `\`${n}\``).join(', ');
        await c.query(`INSERT IGNORE INTO ${b.db}.${t} (${names}) SELECT ${names} FROM ${a.db}.${t} WHERE role_key IN (?)`, [missing]);
      }
    } finally { await c.end(); }
  }
  for (const p of list) {
    await mexec('INSERT IGNORE INTO memberships (user_id, company_id, role, position_key) VALUES (?, ?, ?, ?)', [p.user_id, b.id, p.role, p.position_key]);
    await mexec('INSERT IGNORE INTO membership_roles (user_id, company_id, role_key) SELECT user_id, ?, role_key FROM membership_roles WHERE company_id = ? AND user_id = ?', [b.id, a.id, p.user_id]);
  }
  return list.length;
}

/** Runs into this shop, newest first. One cut off by a restart is marked as failed: its transaction went with it. */
export async function importsFor(toId: number): Promise<RowDataPacket[]> {
  const free = await mqOne<RowDataPacket>('SELECT IS_FREE_LOCK(?) AS f', [LOCK]);
  if (Number(free?.f) === 1) {
    await mexec(`UPDATE shop_imports SET state = 'failed', step = NULL, finished_at = NOW(),
      error = 'The server stopped during the copy. Use Check first again: if the files are still listed to copy, nothing was changed.'
      WHERE target_company_id = ? AND state = 'running' AND started_at < DATE_SUB(NOW(), INTERVAL 1 MINUTE)`, [toId]);
  }
  return mq<RowDataPacket[]>(`SELECT i.id, i.state, i.step, i.error, i.result, i.started_at, i.finished_at, c.name AS source
    FROM shop_imports i LEFT JOIN companies c ON c.id = i.source_company_id WHERE i.target_company_id = ? AND i.kind = 'shop' ORDER BY i.id DESC LIMIT 10`, [toId]);
}
