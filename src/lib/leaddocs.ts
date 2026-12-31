import fsp from 'node:fs/promises';
import path from 'node:path';
import { RowDataPacket } from 'mysql2/promise';
import { tq, tqOne, texec, withTenantTx } from '../db/tenant';
import { answersToFile, WorkOrder } from './workorder';
import { reconcile } from './pay';
import { enqueueDerivative } from '../queue';
import { makeDerivatives } from '../jobs/derivatives';
import { absolutePath, extOfKey, removeFile, storageKey } from './storage';

/**
 * Work order photos taken on a lead, and getting them onto its repair order.
 *
 * The file gets its own copy of the bytes. Deleting a document deletes what is
 * on disk, so a shared copy would vanish from the lead when somebody tidied the
 * file, or the other way round.
 */

async function copyFile(cid: number, from: string): Promise<string> {
  const to = storageKey(cid, extOfKey(from));
  await fsp.mkdir(path.dirname(absolutePath(to)), { recursive: true });
  await fsp.copyFile(absolutePath(from), absolutePath(to));
  return to;
}

/** Safe to call again: `ro_document_id` marks what has already gone across. */
export async function leadPhotosToFile(cid: number, leadId: number, roId: number, user: { id: number; name: string }): Promise<number> {
  const lead = await tqOne<RowDataPacket>(cid, 'SELECT lead_number FROM leads WHERE id = ?', [leadId]);
  const docs = await tq<RowDataPacket[]>(cid,
    'SELECT * FROM lead_documents WHERE lead_id = ? AND deleted_at IS NULL AND ro_document_id IS NULL ORDER BY id', [leadId]);
  const signed = await tq<RowDataPacket[]>(cid,
    'SELECT * FROM work_orders WHERE lead_id = ? AND ro_id IS NULL ORDER BY id', [leadId]);
  let n = 0;
  for (const d of docs) {
    try {
      const key = await copyFile(cid, String(d.storage_key));
      const thumb = d.thumb_key ? await copyFile(cid, String(d.thumb_key)).catch(() => null) : null;
      const pdf = extOfKey(key) === 'pdf';
      const wo = signed.find(w => Number(w.lead_document_id) === Number(d.id));
      const r = await texec(cid, `
        INSERT INTO documents
          (ro_id, doc_type, label, storage_key, thumb_key, thumb_state, mime_type, width, height,
           is_image, is_pdf, size_bytes, is_money_doc, uploaded_by, uploaded_name)
        VALUES (?, 'work_order', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        [roId, wo ? String(d.label) : `Work order from lead ${lead?.lead_number ?? leadId}`, key, thumb, thumb ? 'ready' : 'pending',
         d.mime_type, d.width, d.height, pdf ? 0 : 1, pdf ? 1 : 0, d.size_bytes, d.uploaded_by, d.uploaded_name]);
      await texec(cid, 'UPDATE lead_documents SET ro_document_id = ? WHERE id = ?', [r.insertId, d.id]);
      if (!thumb && !await enqueueDerivative({ companyId: cid, documentId: r.insertId })) {
        await makeDerivatives({ companyId: cid, documentId: r.insertId }).catch(() => undefined);
      }
      if (wo) await texec(cid, 'UPDATE work_orders SET ro_id = ?, document_id = ? WHERE id = ?', [roId, r.insertId, wo.id]);
      else n++;
    } catch (e) {
      /* One unreadable photo must not undo the conversion it rode in on. */
      console.error('[leaddocs] could not copy to file', cid, d.id, (e as Error).message);
    }
  }
  if (n) {
    await texec(cid, `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
      [roId, `${n} work order photo${n === 1 ? '' : 's'} added from lead ${lead?.lead_number ?? leadId}.`, user.id, user.name]);
  }
  /* A rental agreement signed on the lead stays on its own row, found through the lead. */
  await texec(cid, `UPDATE repair_orders SET rental_provider = 'Loaner' WHERE id = ? AND COALESCE(rental_provider, '') = ''
    AND EXISTS (SELECT 1 FROM rentals WHERE lead_id = ? AND back_on IS NULL)`, [roId, leadId]);
  /* What the customer signed goes onto the file, the latest one only. A file made
     from this lead takes it all; one that already existed has its blanks filled. */
  const last = signed[signed.length - 1];
  if (last) {
    try {
      const made = await tqOne<RowDataPacket>(cid, "SELECT 1 FROM leads WHERE id = ? AND ro_link_kind = 'converted'", [leadId]);
      const money = await withTenantTx(cid, c => answersToFile(c, roId, JSON.parse(String(last.data)) as WorkOrder, !!made, user));
      if (money) await reconcile(cid, roId, `deductible set from the signed work order by ${user.name}`);
    } catch (e) {
      console.error('[leaddocs] could not put the signed work order on the file', cid, last.id, (e as Error).message);
    }
  }
  return n;
}

/** The lead was on the wrong file, so another customer's paperwork comes off it. */
export async function leadPhotosOffFile(cid: number, leadId: number, roId: number): Promise<void> {
  const docs = await tq<RowDataPacket[]>(cid, `
    SELECT d.id, d.storage_key, d.thumb_key FROM lead_documents l JOIN documents d ON d.id = l.ro_document_id
     WHERE l.lead_id = ? AND d.ro_id = ? AND d.deleted_at IS NULL`, [leadId, roId]);
  /* Signed for the file itself: that one is the file's, and the lead's copy goes. */
  const own = await tq<RowDataPacket[]>(cid, `
    SELECT w.id, w.lead_document_id, w.document_id, l.storage_key FROM work_orders w JOIN lead_documents l ON l.id = w.lead_document_id
     WHERE w.lead_id = ? AND w.ro_id = ? AND w.signed_on = 'ro'`, [leadId, roId]);
  for (const w of own) {
    await texec(cid, 'UPDATE lead_documents SET deleted_at = NOW(), ro_document_id = NULL WHERE id = ?', [w.lead_document_id]);
    await texec(cid, 'UPDATE work_orders SET lead_id = NULL, lead_document_id = NULL WHERE id = ?', [w.id]);
    await removeFile(String(w.storage_key));
  }
  await texec(cid, 'UPDATE work_orders SET ro_id = NULL, document_id = NULL WHERE lead_id = ? AND ro_id = ?', [leadId, roId]);
  for (const d of docs) {
    if (own.some(w => Number(w.document_id) === Number(d.id))) continue;
    await texec(cid, 'UPDATE documents SET deleted_at = NOW() WHERE id = ?', [d.id]);
    await removeFile(String(d.storage_key));
    if (d.thumb_key) await removeFile(String(d.thumb_key));
  }
  await texec(cid, 'UPDATE lead_documents SET ro_document_id = NULL WHERE lead_id = ?', [leadId]);
}
