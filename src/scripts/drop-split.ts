/**
 * Drop fees on cars with two or three salespeople, divided equally.
 *
 *   npm run drop-split                     what it would change, touching nothing
 *   npm run drop-split -- --go             change them
 *   npm run drop-split -- --go --shop 4    one shop
 *
 * Until a0.8.50 salesperson 1 got the whole drop fee. This brings the files
 * already split into line, through the same `reconcile` everything else uses.
 * A file whose whole fee was already paid out is left as it was paid.
 *
 * Safe to run again.
 */
import { RowDataPacket } from 'mysql2/promise';
import { closeMaster, mq } from '../db/master';
import { closeAllTenants, tq } from '../db/tenant';
import { reconcile, targetLines } from '../lib/pay';

const usd = (c: number) => (c < 0 ? '-$' : '$') + (Math.abs(c) / 100).toFixed(2);

async function main(): Promise<void> {
  const go = process.argv.includes('--go');
  const at = process.argv.indexOf('--shop');
  const shop = at >= 0 ? (process.argv[at + 1] ?? '').trim().toLowerCase() : null;
  if (shop === '') { console.log('Give a shop number or name after --shop.'); process.exitCode = 1; await closeMaster(); return; }

  console.log('Drop fees on cars with two or more salespeople');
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
      const names = new Map((await tq<RowDataPacket[]>(s.id, 'SELECT user_id, display_name FROM staff')).map(x => [Number(x.user_id), String(x.display_name)]));
      const files = await tq<Array<RowDataPacket & { id: number; ro_number: string }>>(s.id, `
        SELECT id, ro_number FROM repair_orders
         WHERE (sales2_user_id IS NOT NULL OR sales3_user_id IS NOT NULL)
           AND voided_at IS NULL AND moved_to_company_id IS NULL ORDER BY id`);
      let n = 0;
      const lines: string[] = [];
      for (const f of files) {
        try {
          const want = (await targetLines(s.id, f.id)).lines.filter(l => l.kind === 'drop');
          /* What each person has been given for the drop so far, with anything written against it since. */
          const have = await tq<RowDataPacket[]>(s.id, `
            SELECT l.user_id, SUM(l.amount_cents + COALESCE((SELECT SUM(a.amount_cents) FROM commission_lines a
                     WHERE a.supersedes_id = l.id AND a.kind = 'adjustment' AND a.manual = 0), 0)) AS cents
              FROM commission_lines l WHERE l.ro_id = ? AND l.kind = 'drop' GROUP BY l.user_id`, [f.id]);
          const now = new Map(have.map(h => [Number(h.user_id), Number(h.cents)]));
          const next = new Map(want.map(w => [w.user_id, w.amount_cents]));
          const moved = [...new Set([...now.keys(), ...next.keys()])].filter(u => (now.get(u) ?? 0) !== (next.get(u) ?? 0));
          if (!moved.length) continue;
          n++;
          lines.push(`      RO ${f.ro_number}: ` + moved.map(u =>
            `${names.get(u) ?? `user ${u}`} ${usd(now.get(u) ?? 0)} to ${usd(next.get(u) ?? 0)}`).join(', '));
          if (!go) continue;
          await reconcile(s.id, f.id, 'drop fee divided between the salespeople');
          changed++;
        } catch (e) {
          failed++;
          lines.push(`      FAILED RO ${f.ro_number}: ${(e as Error).message}`);
        }
      }
      found += n;
      console.log(`${s.name} (${s.id}): ${files.length} files with two or more salespeople, ${n} to change`);
      for (const l of lines) console.log(l);
      console.log('');
    } catch (e) {
      failed++;
      console.log(`${s.name} (${s.id}): SKIPPED, ${(e as Error).message}\n`);
    }
  }

  console.log(go ? `${changed} file(s) changed.` : `${found} file(s) to change.`);
  if (failed) { console.log(`${failed} problem(s), listed above.`); process.exitCode = 1; }
  if (!go && found) console.log('To change them:  npm run drop-split -- --go');
  await closeAllTenants();
  await closeMaster();
}

main().catch(e => { console.error(e); process.exit(1); });
