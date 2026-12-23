/**
 * Approval check: open files at Parts Needed or past it, marked approved properly.
 *
 *   npm run approval-check                     what it would change, touching nothing
 *   npm run approval-check -- --go             change them
 *   npm run approval-check -- --go --shop 4    one shop
 *
 * Until a0.8.31 an EMS import wrote "approved" on an estimate or supplement with
 * nobody deciding it. Those have no decided date, which is how they are found.
 * A car at Parts Needed or past it was approved by being moved there, so this
 * writes the date of that move on the supplement, and on the file if its
 * approved date is blank.
 *
 * It never changes an amount, a pay stamp or a commission, and sends nothing.
 * What needs a person is listed and left alone: a supplement still waiting, a
 * file before Parts Needed that says approved, one stopped at Supplement Needed
 * or Sent since the import, and a file with no approval stamp for sales pay.
 *
 * Safe to run again.
 */
import { RowDataPacket } from 'mysql2/promise';
import { closeMaster, mq } from '../db/master';
import { closeAllTenants, tq, withTenantTx } from '../db/tenant';
import { auditIn, Actor } from '../lib/audit';
import { isWaiting } from '../lib/approval';

const SYSTEM: Actor = {
  user: { id: null as unknown as number, name: 'System — approval check' },
  source: 'system'
};

const BEFORE_PARTS = new Set(['intake', 'assess']);

interface FileRow extends RowDataPacket {
  id: number; ro_number: string; status_slot: string; group_id: string; label: string;
  approved_at: Date | null; opened_at: Date; stamped_at: Date | null; who: string | null;
}
interface SuppRow extends RowDataPacket { id: number; ro_id: number; seq: number; state: string; decided_at: Date | null; created_at: Date }
interface MoveRow extends RowDataPacket { ro_id: number; from_slot: string | null; to_slot: string; from_group: string | null; to_group: string | null; created_at: Date }

const nameOf = (s: SuppRow) => Number(s.seq) ? `Supplement ${s.seq}` : 'Estimate';
const day = (d: Date) => new Date(d).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });

async function main(): Promise<void> {
  const go = process.argv.includes('--go');
  const at = process.argv.indexOf('--shop');
  const shop = at >= 0 ? (process.argv[at + 1] ?? '').trim().toLowerCase() : null;
  if (shop === '') { console.log('Give a shop number or name after --shop.'); process.exitCode = 1; await closeMaster(); return; }

  console.log('Approval check: open files at Parts Needed or past it');
  console.log(go ? 'mode: CHANGE (--go)\n' : 'mode: report only, nothing is changed\n');

  const all = await mq<Array<RowDataPacket & { id: number; name: string }>>(
    `SELECT c.id, c.name FROM companies c JOIN company_databases cd ON cd.company_id = c.id
      WHERE c.status <> 'closed' ORDER BY c.id`);
  const shops = shop ? all.filter(s => String(s.id) === shop || s.name.toLowerCase().includes(shop)) : all;
  if (!shops.length) {
    console.log(`No shop matches. Shops: ${all.map(s => `${s.id} ${s.name}`).join(', ')}`);
    process.exitCode = 1;
  }

  let found = 0, changed = 0, failed = 0;

  for (const s of shops) {
    try {
      const files = await tq<FileRow[]>(s.id, `
        SELECT r.id, r.ro_number, r.status_slot, st.group_id, st.label, r.approved_at, r.opened_at, t.fired_at AS stamped_at,
               CONCAT_WS(', ', NULLIF(CONCAT_WS(' ', v.year, v.make, v.model), ''), c.name) AS who
          FROM repair_orders r
          JOIN statuses st ON st.slot_id = r.status_slot
          LEFT JOIN vehicles v ON v.id = r.vehicle_id
          LEFT JOIN clients c ON c.id = r.client_id
          LEFT JOIN ro_triggers t ON t.ro_id = r.id AND t.trigger_key = 'approval'
         WHERE r.close_date IS NULL AND r.closed_at IS NULL AND r.voided_at IS NULL
           AND r.total_loss_at IS NULL AND r.cancelled_at IS NULL
         ORDER BY r.id`);
      const ids = files.map(f => f.id);
      const supps = ids.length ? await tq<SuppRow[]>(s.id,
        'SELECT id, ro_id, seq, state, decided_at, created_at FROM supplements WHERE ro_id IN (?) ORDER BY seq', [ids]) : [];
      const moves = ids.length ? await tq<MoveRow[]>(s.id, `
        SELECT h.ro_id, h.from_slot, h.to_slot, a.group_id AS from_group, b.group_id AS to_group, h.created_at
          FROM ro_status_history h
          LEFT JOIN statuses a ON a.slot_id = h.from_slot LEFT JOIN statuses b ON b.slot_id = h.to_slot
         WHERE h.ro_id IN (?) ORDER BY h.created_at, h.id`, [ids]) : [];

      const lines: string[] = [], look: string[] = [];
      let toChange = 0;

      for (const f of files) {
        const mine = supps.filter(x => x.ro_id === f.id);
        const undated = mine.filter(x => x.state === 'approved' && !x.decided_at);
        const waiting = mine.filter(x => ['draft', 'sent', 'awaiting'].includes(x.state));
        const title = `RO ${f.ro_number}  ${f.who || 'nothing on file'}  (${f.label})`;

        if (BEFORE_PARTS.has(f.group_id)) {
          if (undated.length || f.approved_at) look.push(`${title}: says approved, and is before Parts Needed`);
          continue;
        }

        /* Every time the car went from waiting on an answer into work. */
        const intoWork = moves.filter(m => m.ro_id === f.id && m.to_group
          && !isWaiting(m.to_slot, m.to_group) && isWaiting(m.from_slot, m.from_group)).map(m => new Date(m.created_at));
        const stopped = isWaiting(f.status_slot, f.group_id);

        const fileDate = f.approved_at ? null : new Date(f.stamped_at ?? intoWork[0] ?? f.opened_at);
        const set: Array<{ x: SuppRow; on: Date }> = [];
        for (const x of undated) {
          const made = new Date(x.created_at);
          const move = intoWork.find(d => d >= made);
          if (move) set.push({ x, on: move });
          else if (!stopped) set.push({ x, on: made });
          else look.push(`${title}: ${nameOf(x)} says approved, and the car has not gone back to work since it came in`);
        }
        if (waiting.length) look.push(`${title}: ${waiting.map(nameOf).join(', ')} still waiting on approval`);
        if (!f.stamped_at) look.push(`${title}: no approval date for sales pay. To set one, type the Approved date on the file`);
        if (!fileDate && !set.length) continue;

        toChange++;
        const what = [
          fileDate ? `file approved ${day(fileDate)}` : null,
          ...set.map(z => `${nameOf(z.x)} approved ${day(z.on)}`)
        ].filter(Boolean).join(', ');
        lines.push(`      ${title}: ${what}`);
        if (!go) continue;

        try {
          await withTenantTx(s.id, async (c) => {
            /* Read again under the lock: somebody may be working on this file. */
            const [rows] = await c.query<RowDataPacket[]>(
              `SELECT status_slot, close_date, closed_at, voided_at FROM repair_orders WHERE id = ? FOR UPDATE`, [f.id]);
            const now = rows[0];
            if (!now || now.status_slot !== f.status_slot || now.close_date || now.closed_at || now.voided_at) {
              throw new Error('the file changed while this was running, so it was left alone. Run it again');
            }
            if (fileDate) await c.query('UPDATE repair_orders SET approved_at = ? WHERE id = ? AND approved_at IS NULL', [fileDate, f.id]);
            for (const z of set) {
              await c.query(`UPDATE supplements SET decided_at = ? WHERE id = ? AND state = 'approved' AND decided_at IS NULL`, [z.on, z.x.id]);
            }
            await auditIn(c, SYSTEM, {
              entity: 'repair_order', entityId: f.id, roId: f.id, action: 'approval_check', area: 'Repair order',
              label: `Marked approved: ${what}`.slice(0, 250), changes: [], note: null, detail: { script: 'approval-check' }
            });
            await c.query(`INSERT INTO ro_notes (ro_id, kind, body, user_name) VALUES (?, 'auto', ?, 'System')`,
              [f.id, `Marked approved because the car is at Parts Needed or past it: ${what}.`]);
          });
          changed++;
        } catch (e) {
          failed++;
          lines.push(`      FAILED RO ${f.ro_number}: ${(e as Error).message}`);
        }
      }

      found += toChange;
      console.log(`${s.name} (${s.id}): ${files.length} open files, ${toChange} to mark approved`);
      for (const l of lines) console.log(l);
      if (look.length) {
        console.log(`   Not changed, please look at these (${look.length}):`);
        for (const l of look) console.log(`      ${l}`);
      }
      console.log('');
    } catch (e) {
      failed++;
      console.log(`${s.name} (${s.id}): SKIPPED, ${(e as Error).message}\n`);
    }
  }

  console.log(go ? `${changed} file(s) changed.` : `${found} file(s) to mark approved.`);
  if (failed) { console.log(`${failed} problem(s), listed above.`); process.exitCode = 1; }
  if (!go && found) console.log('To change them:  npm run approval-check -- --go');
  await closeAllTenants();
  await closeMaster();
}

main().catch(e => { console.error(e); process.exit(1); });
