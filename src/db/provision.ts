import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { config } from '../config';
import { adminConnection, mexec, mqOne } from './master';
import { buildTemplate, toHours, NOTIF_GROUPS, ShopType } from './status-template';
import { defaultRoutesFor } from '../lib/status-routes';
import { hashPassword } from '../auth/password';
import { DERIVED_REF, dropTenantLogin, grantTenantLogin } from '../lib/tenant-credentials';
import { runTolerant } from './alter';
import { plan as billingPlan, seatsOf } from '../lib/billing';

const TENANT_SQL = path.join(__dirname, '..', '..', 'db', 'tenant.sql');

export interface ProvisionInput {
  name: string;
  slug: string;
  city?: string;
  state?: string;
  timezone?: string;
  shopType: ShopType;
  planCode?: string;
  /** Ignored — kept so older callers compile. Seats come from the plan. */
  seats?: number;
  extraSeatBlocks?: number;
  ownerName: string;
  ownerEmail: string;
  ownerPassword?: string;
  actorUserId?: number | null;
}

export interface ProvisionResult {
  companyId: number;
  dbName: string;
  ownerUserId: number;
  statusCount: number;
  tempPassword: string | null;
  /** The owner already had an account, so no password was set. */
  ownerExisting: boolean;
}

const SLUG_OK = /^[a-z][a-z0-9]{1,30}$/;

/**
 * Create a company: master row, its own database, the tenant schema, the
 * status template for its shop type, and one owner login.
 *
 * Not transactional across both databases — MariaDB cannot roll back DDL.
 * On failure the tenant database is dropped and the master rows removed.
 */
export async function provisionCompany(input: ProvisionInput): Promise<ProvisionResult> {
  const slug = input.slug.toLowerCase().trim();
  if (!SLUG_OK.test(slug)) {
    throw new Error('Slug must be lowercase letters and digits, starting with a letter, 2-31 characters.');
  }

  const dbName = `es_${slug}`;
  const clash = await mqOne<RowDataPacket>('SELECT id FROM companies WHERE slug = ?', [slug]);
  if (clash) throw new Error(`A company with slug "${slug}" already exists.`);

  const schema = await fs.readFile(TENANT_SQL, 'utf8');

  /* Seats are derived from the plan and its extra blocks, never typed. */
  const planCode = input.planCode ?? 'trial';
  const planRow = await billingPlan(planCode);
  if (!planRow || !planRow.is_active) throw new Error(`Unknown plan "${planCode}".`);
  const blocks = Math.max(0, Math.floor(input.extraSeatBlocks ?? 0));

  let companyId = 0;
  const admin = await adminConnection();

  try {
    const res = await mexec(
      `INSERT INTO companies (slug, name, city, state, timezone, shop_type, plan_code, status, seats, extra_seat_blocks, owner_email)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [slug, input.name, input.city ?? null, input.state ?? null, input.timezone ?? 'America/Chicago',
       input.shopType, planCode,
       planCode === 'trial' ? 'trial' : 'active',
       seatsOf(planRow, blocks), blocks, input.ownerEmail]
    );
    companyId = res.insertId;

    await admin.query(`CREATE DATABASE \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await admin.query(`USE \`${dbName}\``);
    await admin.query(schema);

    /*
     * And then every tenant migration, in order, on top.
     *
     * `tenant.sql` is the schema as somebody remembered to write it down;
     * the migrations are the schema as it actually grew. The two drift — a
     * column added in a migration and never folded back in is invisible until
     * somebody provisions a new shop months later and a screen 500s on a
     * column that exists everywhere else. That is exactly how the demo shop
     * arrived without `documents.is_image`.
     *
     * So the base file is loaded and the migrations are replayed over it.
     * Anything already present says "duplicate" and is skipped, which is the
     * same tolerance `npm run migrate` has always had. A new shop now lands at
     * the same version as every other one, whatever the base file forgot.
     */
    const applied = await applyTenantMigrations(admin);

    /* This shop's own MySQL login, scoped to this database and nothing else.
       Created before the row is written, so a failure here rolls the whole
       provision back rather than leaving a shop pointed at a login that does
       not exist. Falls back to the shared login only when no master secret is
       configured — the one place a fallback is right, because refusing to
       create shops on a box mid-migration would be worse than the risk. */
    let secretRef = 'DEFAULT';
    let dbUser = config.db.user;
    if (config.tenantMasterSecret) {
      const login = await grantTenantLogin(admin, {
        company_id: companyId, db_name: dbName, db_host: config.db.host
      });
      secretRef = DERIVED_REF;
      dbUser = login.user;
    }

    await mexec(
      `INSERT INTO company_databases (company_id, db_host, db_port, db_name, db_user, secret_ref, schema_version, migrated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
      [companyId, config.db.host, config.db.port, dbName, dbUser, secretRef, applied]
    );

    const statusCount = await seedTenant(admin, dbName, input.shopType);

    const ownerExisting = !!await mqOne<RowDataPacket>('SELECT id FROM users WHERE email = ?', [input.ownerEmail]);
    const tempPassword = input.ownerPassword ?? randomPassword();
    const ownerUserId = await createOwner(
      companyId, input.ownerName, input.ownerEmail, tempPassword, !input.ownerPassword
    );

    await admin.query(
      `INSERT INTO staff (user_id, display_name, position_key, active) VALUES (?, ?, 'office', 1)`,
      [ownerUserId, input.ownerName]
    );

    await mexec('UPDATE companies SET provisioned_at = NOW() WHERE id = ?', [companyId]);
    await mexec(
      `INSERT INTO platform_audit (actor_user_id, company_id, action, detail)
       VALUES (?, ?, 'company.provisioned', ?)`,
      [input.actorUserId ?? null, companyId,
       JSON.stringify({ slug, dbName, shopType: input.shopType, statusCount })]
    );

    return {
      companyId, dbName, ownerUserId, statusCount,
      tempPassword: input.ownerPassword || ownerExisting ? null : tempPassword,
      ownerExisting
    };
  } catch (err) {
    try { await admin.query(`DROP DATABASE IF EXISTS \`${dbName}\``); } catch { /* nothing to undo */ }
    if (companyId) {
      /* The login is named after the company id, so it can be cleaned up even
         if we failed before writing the row that records it. */
      try {
        await dropTenantLogin(admin, { company_id: companyId, db_host: config.db.host });
      } catch { /* never created */ }
      try { await mexec('DELETE FROM companies WHERE id = ?', [companyId]); } catch { /* cascade */ }
    }
    throw err;
  } finally {
    await admin.end().catch(() => {});
  }
}

/**
 * Replay every numbered tenant migration onto a database that has just been
 * created from `tenant.sql`. Returns the version it ends up at, which is what
 * `company_databases.schema_version` records — so `npm run migrate` afterwards
 * has nothing left to do for this shop.
 *
 * Duplicate columns, keys and tables are skipped rather than fatal: most of
 * what a migration adds is already in the base file, and the ones that are not
 * are precisely the point of doing this.
 */
async function applyTenantMigrations(admin: Connection): Promise<number> {
  const dir = path.join(__dirname, '..', '..', 'db', 'migrations', 'tenant');
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return 1;
  }

  const steps = names
    .filter(n => /^\d+.*\.sql$/i.test(n))
    .map(n => ({ version: Number(n.split('_')[0]), name: n }))
    .sort((a, b) => a.version - b.version);

  let at = 1;
  for (const step of steps) {
    const sql = await fs.readFile(path.join(dir, step.name), 'utf8');
    for (const stmt of splitStatements(sql)) {
      try {
        /* Per-clause tolerance, not per-statement. A multi-column ALTER is
           atomic, so one already-present column would otherwise discard its
           siblings — which is how a new shop ended up without
           `documents.thumb_key` and failed on migration 008. See db/alter.ts. */
        const res = await runTolerant(admin, stmt);
        if (res.recovered.length) {
          console.log(`  ${step.name}: base schema had drifted, applied ` +
            `${res.recovered.length} clause(s) individually`);
        }
      } catch (e) {
        throw new Error(`${step.name}: ${(e as Error).message}`);
      }
    }
    at = step.version;
  }
  return at;
}

/** Statements out of a .sql file: semicolons, minus the ones inside strings. */
function splitStatements(sql: string): string[] {
  return sql
    .split(/;\s*$/m)
    .map(s => s.replace(/^\s*--.*$/gm, '').trim())
    .filter(Boolean);
}

/**
 * Seeds lanes, status groups, statuses and the notification groups.
 *
 * **Every insert here upserts, and the template wins.**
 *
 * This runs AFTER the migrations have been replayed, and some migrations seed
 * data as well as schema — migration 010 adds the sublet lane, the `lane_sublet`
 * status group and its four statuses, because it had to add them to shops that
 * already existed. On a new shop the template supplies those too, so a plain
 * INSERT collided: `Duplicate entry 'sublet' for key 'PRIMARY'`, and no shop
 * could be created (reported 15 Sep 2026, the second failure of this kind).
 *
 * The template is the authority for a new shop — it knows the shop type, and a
 * migration written for existing shops does not. So a collision overwrites with
 * the template's values rather than being ignored, which also keeps sort_order
 * coherent: migration 010 appends sublet at whatever the end was, the template
 * places it where it belongs.
 */
async function seedTenant(admin: Connection, dbName: string, shopType: ShopType): Promise<number> {
  const { groups, lanes } = buildTemplate(shopType);
  await admin.query(`USE \`${dbName}\``);

  let laneOrder = 0;
  for (const l of lanes) {
    await admin.query(
      `INSERT INTO lanes (lane_key, label, enabled, parts_gate, owner_role, module_tag, sort_order)
       VALUES (?, ?, 1, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         label = VALUES(label), enabled = 1, parts_gate = VALUES(parts_gate),
         owner_role = VALUES(owner_role), module_tag = VALUES(module_tag),
         sort_order = VALUES(sort_order)`,
      [l.key, l.name, l.gate, l.owner, l.mod, ++laneOrder]
    );
  }

  let groupOrder = 0;
  let count = 0;
  for (const g of groups) {
    await admin.query(
      `INSERT INTO status_groups (group_id, label, sort_order, note) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         label = VALUES(label), sort_order = VALUES(sort_order), note = VALUES(note)`,
      [g.id, g.name, ++groupOrder, g.note || null]
    );
    let sub = 0;
    for (const s of g.slots) {
      await admin.query(
        `INSERT INTO statuses
           (slot_id, group_id, lane_key, label, customer_label, kind, owner_role,
            age_yellow_hours, age_red_hours, follow_up_hours, module_tags, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           group_id = VALUES(group_id), lane_key = VALUES(lane_key),
           label = VALUES(label), customer_label = VALUES(customer_label),
           kind = VALUES(kind), owner_role = VALUES(owner_role),
           age_yellow_hours = VALUES(age_yellow_hours),
           age_red_hours = VALUES(age_red_hours),
           follow_up_hours = VALUES(follow_up_hours),
           module_tags = VALUES(module_tags), sort_order = VALUES(sort_order)`,
        [s[0], g.id, laneKeyForSlot(s[0]), s[1], s[2] || null, s[3], s[4],
         toHours(s[5]), toHours(s[6]), toHours(s[7]), s[8] || null, ++sub]
      );
      count++;
    }
  }

  /* Who a status change messages, for the statuses this shop's board actually
     carries. The grid in Admin › Notifications edits these rows; because the
     table now has rows, it — and not NOTIF_GROUPS below — routes status.change
     for this shop from the first file onward. */
  const slotIds: string[] = [];
  for (const g of groups) for (const s of g.slots) slotIds.push(s[0]);
  const routes = defaultRoutesFor(slotIds);
  if (routes.length) {
    await admin.query(
      'INSERT IGNORE INTO status_routes (slot_id, target_kind, target_key) VALUES ?',
      [routes.map(r => [r.slot_id, r.target_kind, r.target_key])]
    );
  }

  /* The older position-and-event router. Still seeded: it carries the other
     seven events (parts arrivals, stalls, SMS replies), and only status.change
     is taken over by the grid above. */
  for (const ng of NOTIF_GROUPS) {
    const [r] = await admin.query<ResultSetHeader>(
      'INSERT INTO notification_groups (name, description) VALUES (?, ?)', [ng.name, ng.note]
    );
    const gid = r.insertId;
    for (const p of ng.positions) {
      await admin.query(
        `INSERT INTO notification_group_members (group_id, member_type, position_key, user_id)
         VALUES (?, 'position', ?, 0)`, [gid, p]
      );
    }
    for (const e of ng.events) {
      await admin.query(
        `INSERT INTO notification_subscriptions (group_id, event_key, enabled, scope, channel_app)
         VALUES (?, ?, 1, 'owned', 1)`, [gid, e]
      );
    }
  }

  return count;
}

function laneKeyForSlot(slot: string): string | null {
  const m = /^lane\.([a-z]+)\./.exec(slot);
  return m ? m[1] : null;
}

async function createOwner(
  companyId: number, name: string, email: string, password: string, mustChange: boolean
): Promise<number> {
  const existing = await mqOne<RowDataPacket & { id: number }>('SELECT id FROM users WHERE email = ?', [email]);
  let userId: number;

  if (existing) {
    userId = existing.id;
  } else {
    const res = await mexec(
      'INSERT INTO users (email, password_hash, name, must_change_pw) VALUES (?, ?, ?, ?)',
      [email, await hashPassword(password), name, mustChange ? 1 : 0]
    );
    userId = res.insertId;
  }

  await mexec(
    `INSERT INTO memberships (user_id, company_id, role) VALUES (?, ?, 'owner')
     ON DUPLICATE KEY UPDATE role = 'owner', status = 'active'`,
    [userId, companyId]
  );
  /* And the multi-role table, which is what every roles-aware screen reads.
     Writing only `memberships.role` here is what left new shops with an empty
     `membership_roles` and a dead pay-plan screen — see master/007. */
  await mexec(
    `INSERT IGNORE INTO membership_roles (user_id, company_id, role_key)
     VALUES (?, ?, 'owner')`,
    [userId, companyId]
  ).catch(() => undefined);
  return userId;
}

function randomPassword(len = 18): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  return Array.from(crypto.randomBytes(len)).map(b => alphabet[b % alphabet.length]).join('');
}

/** Drop a tenant database. Deliberately not wired to any HTTP route. */
export async function destroyCompany(companyId: number): Promise<void> {
  const loc = await mqOne<RowDataPacket & { db_name: string }>(
    'SELECT db_name FROM company_databases WHERE company_id = ?', [companyId]
  );
  const admin = await adminConnection();
  try {
    if (loc) await admin.query(`DROP DATABASE IF EXISTS \`${loc.db_name}\``);
    await mexec('DELETE FROM companies WHERE id = ?', [companyId]);
  } finally {
    await admin.end().catch(() => {});
  }
}
