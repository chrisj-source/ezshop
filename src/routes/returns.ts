import { FastifyInstance } from 'fastify';
import { RowDataPacket } from 'mysql2/promise';
import sharp from 'sharp';
import { tq, tqOne, texec } from '../db/tenant';
import { mq } from '../db/master';
import { requireCompany, companyFeatures } from '../middleware/context';
import { applyMove, mayTouch, MoveFrom, MoveTo } from './ro';
import { storageKey, writeBuffer } from '../lib/storage';
import { enqueueDerivative } from '../queue';
import { makeDerivatives } from '../jobs/derivatives';
import { PdfDoc } from '../lib/pdfdoc';
import { RENTAL_PROVIDERS } from '../lib/profit';
import { sendMail, letter } from '../lib/mail';
import { sendSms, smsReady } from '../lib/sms';
import { fill, fileFacts, shopFacts } from '../lib/sms-status';
import { suppressionState, normalise } from '../lib/suppression';
import { audit } from '../lib/audit';
import { actorFrom } from './audit';
import { config } from '../config';

/**
 * Vehicle returns. Built 21 Dec 2026, a0.8.25.
 *
 * The transporter opens web/return.html from the file, fills in the date and the
 * loaner, and hands the phone to the customer for three questions and a
 * signature. One POST writes the signed PDF into Documents, the return row, a
 * note, and the move to Picked Up.
 *
 * - **The survey is the owner's only.** It is not on the PDF, not in the note,
 *   and not in the drawer for anybody else. Only `lib/survey.ts` reads it.
 * - **An answer that is not Good emails every owner**, through `sendMail`, so an
 *   owner who unsubscribed is still not mailed.
 * - **Three Goods offer the Google review link**, by text, only when the customer
 *   taps Yes on the screen. Decided by Chris on 21 Dec 2026 knowing Google's
 *   policy against asking only happy customers.
 */

/** A rental or loaner the transporter takes back. Enterprise and Hertz we cannot. */
export const PICKUP_PROVIDERS = ['Avis', 'Budget', 'Loaner'];
const FUEL = ['E', '1/4', '1/2', '3/4', 'F'];
const SCORES = ['good', 'okay', 'poor'];
const SCORE_LABEL: Record<string, string> = { good: 'Good', okay: 'Okay', poor: 'Poor' };
const QUESTIONS: Array<{ key: 'clean' | 'comm' | 'repair'; label: string }> = [
  { key: 'clean', label: 'Cleanliness' },
  { key: 'comm', label: 'Communication' },
  { key: 'repair', label: 'Repairs' }
];
/** How long after signing the screen may still answer the review question. */
const REVIEW_WINDOW_MIN = 30;

const providerLabel = (p: string | null) => !p ? 'None' : p === 'Loaner' ? 'Shop loaner' : p;

function ymdIn(tz: string, d = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function longDate(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });
}

interface FileRow extends RowDataPacket {
  id: number; ro_number: string; status_slot: string | null; rental_provider: string | null;
  client_name: string | null; client_phone: string | null;
  year: string | null; make: string | null; model: string | null; color: string | null; vin: string | null;
}

async function fileFor(cid: number, id: number): Promise<FileRow | null> {
  return tqOne<FileRow>(cid, `
    SELECT r.id, r.ro_number, r.status_slot, r.rental_provider,
           c.name AS client_name, c.phone AS client_phone,
           v.year, v.make, v.model, v.color, v.vin
      FROM repair_orders r
      LEFT JOIN clients c ON c.id = r.client_id
      LEFT JOIN vehicles v ON v.id = r.vehicle_id
     WHERE r.id = ? AND r.voided_at IS NULL`, [id]);
}

const vehicleOf = (f: FileRow) => [f.year, f.make, f.model].filter(Boolean).join(' ') || 'Vehicle';

/** Whether a Google review text could go to this customer at all. */
async function reviewReady(cid: number, phone: string | null): Promise<boolean> {
  if (!phone) return false;
  if (!(await companyFeatures(cid)).includes('sms')) return false;
  if (!(await smsReady(cid))) return false;
  const url = await tqOne<RowDataPacket>(cid,
    "SELECT setting_value FROM shop_settings WHERE setting_key = 'google_review_url'").catch(() => null);
  if (!url || !String(url.setting_value ?? '').trim()) return false;
  const t = await tqOne<RowDataPacket>(cid, "SELECT enabled FROM sms_templates WHERE trigger_key = 'review'").catch(() => null);
  if (!t || Number(t.enabled) !== 1) return false;
  const dest = normalise('sms', phone);
  if (!dest) return false;
  if ((await suppressionState('sms', dest, cid)).suppressed) return false;
  /* "If they have text messaging on": a live consent on record for the number. */
  const on = await tqOne<RowDataPacket>(cid, `
    SELECT 1 AS x FROM consents WHERE channel = 'sms' AND destination = ? AND granted = 1 AND revoked_at IS NULL LIMIT 1`,
    [dest]).catch(() => null);
  return !!on;
}

/** Every owner of this shop with an email address. */
export async function ownerEmails(cid: number): Promise<Array<{ email: string; name: string }>> {
  const rows = await mq<RowDataPacket[]>(`
    SELECT DISTINCT u.email, u.name
      FROM memberships m
      JOIN users u ON u.id = m.user_id
      LEFT JOIN membership_roles mr ON mr.user_id = m.user_id AND mr.company_id = m.company_id
     WHERE m.company_id = ? AND m.status = 'active' AND u.email IS NOT NULL AND u.email <> ''
       AND (mr.role_key = 'owner' OR (mr.role_key IS NULL AND m.role = 'owner'))`, [cid]).catch(() => []);
  return rows.map(r => ({ email: String(r.email), name: String(r.name ?? '') }));
}

export async function registerReturns(app: FastifyInstance): Promise<void> {
  /** What the return screen needs to start. */
  app.get('/api/ro/:id/return', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.returnVehicles) return reply.code(403).send({ error: 'Not permitted' });
    const cid = ctx.company!.id;
    const id = Number((req.params as { id: string }).id);
    if (!await mayTouch(ctx, id)) return reply.code(403).send({ error: 'Not your file' });
    const f = await fileFor(cid, id);
    if (!f) return reply.code(404).send({ error: 'No such repair order' });

    const earlier = await tq<RowDataPacket[]>(cid,
      'SELECT returned_on, user_name FROM vehicle_returns WHERE ro_id = ? ORDER BY signed_at DESC', [id]).catch(() => []);
    const tz = ctx.company!.timezone || 'America/Chicago';
    return {
      id: f.id, ro: f.ro_number, vehicle: vehicleOf(f), color: f.color ?? '', customer: f.client_name ?? '',
      rental: f.rental_provider ?? '',
      providers: RENTAL_PROVIDERS, pickup: PICKUP_PROVIDERS, fuel: FUEL,
      today: ymdIn(tz),
      driver: ctx.user.name,
      earlier: earlier.map(e => ({ on: (e.returned_on instanceof Date ? e.returned_on.toISOString() : String(e.returned_on)).slice(0, 10), by: e.user_name }))
    };
  });

  app.post('/api/ro/:id/return', { bodyLimit: 1_500_000 }, async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.returnVehicles) return reply.code(403).send({ error: 'Not permitted' });
    const cid = ctx.company!.id;
    const id = Number((req.params as { id: string }).id);
    if (!await mayTouch(ctx, id)) return reply.code(403).send({ error: 'Not your file' });
    const f = await fileFor(cid, id);
    if (!f) return reply.code(404).send({ error: 'No such repair order' });

    const b = (req.body ?? {}) as {
      returnedOn?: string; rental?: string; miles?: number | string | null; fuel?: string | null;
      clean?: string | null; comm?: string | null; repair?: string | null; comment?: string | null;
      signerName?: string; signature?: string;
    };
    const tz = ctx.company!.timezone || 'America/Chicago';
    const today = ymdIn(tz);

    /* ---- check everything before writing anything */
    const on = String(b.returnedOn ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(on) || isNaN(Date.parse(on + 'T12:00:00Z'))) return reply.code(400).send({ error: 'Enter the date returned.' });
    if (on > today) return reply.code(400).send({ error: 'The date returned cannot be in the future.' });
    if (Date.parse(today) - Date.parse(on) > 60 * 86400000) return reply.code(400).send({ error: 'The date returned is more than 60 days ago.' });

    const rental = String(b.rental ?? '');
    if (rental && !RENTAL_PROVIDERS.includes(rental)) return reply.code(400).send({ error: 'Unknown rental or loaner.' });
    const pickedUp = PICKUP_PROVIDERS.includes(rental);
    let miles: number | null = null, fuel: string | null = null;
    if (pickedUp) {
      const m = String(b.miles ?? '').replace(/[,\s]/g, '');
      if (!/^\d{1,7}$/.test(m)) return reply.code(400).send({ error: 'Enter the loaner\u2019s mileage.' });
      miles = Number(m);
      fuel = String(b.fuel ?? '');
      if (!FUEL.includes(fuel)) return reply.code(400).send({ error: 'Pick the loaner\u2019s fuel level.' });
    }

    const score = (v: unknown) => v == null || v === '' ? null : SCORES.includes(String(v)) ? String(v) : 'bad';
    const scores = { clean: score(b.clean), comm: score(b.comm), repair: score(b.repair) };
    if (Object.values(scores).includes('bad')) return reply.code(400).send({ error: 'Unknown survey answer.' });
    const comment = String(b.comment ?? '').trim().slice(0, 2000) || null;

    const signer = String(b.signerName ?? '').trim().replace(/\s+/g, ' ');
    if (!signer) return reply.code(400).send({ error: 'Enter the name of the person signing.' });
    if (signer.length > 120) return reply.code(400).send({ error: 'That name is too long.' });

    const sig = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.signature ?? ''));
    if (!sig) return reply.code(400).send({ error: 'The customer has not signed.' });
    const png = Buffer.from(sig[1], 'base64');
    if (png.length > 1_000_000) return reply.code(400).send({ error: 'The signature is too large.' });

    /* The signature onto white, cropped to the ink. A blank pad crops to nothing. */
    let jpeg: Buffer, sw: number, sh: number;
    try {
      const meta = await sharp(png).metadata();
      if (!meta.width || !meta.height || meta.width > 3000 || meta.height > 2000) throw new Error('size');
      const stats = await sharp(png).ensureAlpha().stats();
      if (stats.channels[3].max === 0) return reply.code(400).send({ error: 'The customer has not signed.' });
      const flat = await sharp(png).flatten({ background: '#ffffff' }).trim({ threshold: 10 }).extend({
        top: 10, bottom: 10, left: 10, right: 10, background: '#ffffff' }).jpeg({ quality: 90 }).toBuffer({ resolveWithObject: true });
      jpeg = flat.data; sw = flat.info.width; sh = flat.info.height;
    } catch {
      return reply.code(400).send({ error: 'The signature could not be read. Clear it and sign again.' });
    }

    /* ---- the PDF. No survey on it: the survey is the owner's only. */
    const shop = await shopFacts(cid);
    const signedAt = new Date();
    const signedText = signedAt.toLocaleString('en-US', { timeZone: tz, month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    const pdf = new PdfDoc();
    pdf.text(pdf.left, pdf.y, 'Vehicle return', 20, 'bold'); pdf.y += 28;
    pdf.text(pdf.left, pdf.y, [shop.shopName, shop.shopPhone].filter(Boolean).join('  \u00B7  '), 10, 'regular', 0.35); pdf.y += 26;

    const rentalLine = !rental ? 'None'
      : pickedUp ? `${providerLabel(rental)}, picked up by ${ctx.user.name}`
      : `${providerLabel(rental)}, returned by the customer (not picked up)`;
    const rows: Array<[string, string]> = [
      ['Customer', f.client_name ?? ''],
      ['Vehicle', [vehicleOf(f), f.color].filter(Boolean).join(', ')],
      ['VIN', f.vin ?? ''],
      ['RO', f.ro_number],
      ['Date returned', longDate(on)],
      ['Returned by', ctx.user.name],
      ['Rental or loaner', rentalLine]
    ];
    if (pickedUp) rows.push(['Loaner mileage', miles!.toLocaleString('en-US')], ['Loaner fuel', fuel === 'E' ? 'Empty' : fuel === 'F' ? 'Full' : fuel + ' tank']);
    for (const [k, v] of rows) {
      pdf.rule(pdf.left, pdf.y, pdf.right);
      pdf.y += 7;
      pdf.text(pdf.left, pdf.y, k, 10, 'regular', 0.35);
      pdf.para(v || '-', 11, 'regular', 0, pdf.left + 150, pdf.right - pdf.left - 150);
      pdf.y += 1;
    }
    pdf.rule(pdf.left, pdf.y, pdf.right);
    pdf.y += 24;
    pdf.para(pickedUp
      ? 'I received my vehicle, and I handed the loaner back to the driver.'
      : 'I received my vehicle.', 12);
    pdf.y += 14;
    pdf.room(130);
    const used = pdf.image(jpeg, sw, sh, pdf.left, pdf.y, 300, 90);
    pdf.y += used + 4;
    pdf.rule(pdf.left, pdf.y, pdf.left + 320, 0, 0.75);
    pdf.y += 6;
    pdf.text(pdf.left, pdf.y, `${signer}  \u00B7  signed ${signedText}`, 10);
    pdf.y += 30;
    pdf.para(`Saved to RO ${f.ro_number} in Easy Shop. This record was made when it was signed and cannot be edited.`, 9, 'regular', 0.35);
    const pdfBuf = pdf.build({ title: `Vehicle return RO ${f.ro_number}` });

    const key = storageKey(cid, 'pdf');
    const bytes = await writeBuffer(key, pdfBuf);
    const label = `Vehicle return ${longDate(on)}`;
    const doc = await texec(cid, `
      INSERT INTO documents (ro_id, doc_type, label, storage_key, thumb_state, mime_type, is_image, is_pdf, page_count,
                             size_bytes, is_money_doc, uploaded_by, uploaded_name)
      VALUES (?, 'vehicle_return', ?, ?, 'pending', 'application/pdf', 0, 1, 1, ?, 0, ?, ?)`,
      [id, label, key, bytes, ctx.user.id, ctx.user.name]);
    const docId = doc.insertId;
    if (!(await enqueueDerivative({ companyId: cid, documentId: docId }))) {
      await makeDerivatives({ companyId: cid, documentId: docId }).catch(e => req.log.error({ err: e }, 'return thumb'));
    }

    const allGood = QUESTIONS.every(q => scores[q.key] === 'good');
    const offer = allGood && await reviewReady(cid, f.client_phone);
    const notGood = QUESTIONS.filter(q => scores[q.key] && scores[q.key] !== 'good');

    const ret = await texec(cid, `
      INSERT INTO vehicle_returns (ro_id, returned_on, rental_provider, rental_picked_up, loaner_miles, loaner_fuel,
        clean_score, comm_score, repair_score, comment, signer_name, signed_at, document_id, review_offered, user_id, user_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, on, rental || null, pickedUp ? 1 : 0, miles, fuel, scores.clean, scores.comm, scores.repair, comment,
       signer, signedAt, docId, offer ? 1 : 0, ctx.user.id, ctx.user.name]);
    const returnId = ret.insertId;

    /* The note says what the whole floor may know: no survey. */
    const loanerPart = !rental ? ''
      : pickedUp ? ` ${providerLabel(rental)} picked up (${miles!.toLocaleString('en-US')} miles, fuel ${fuel}).`
      : ` Customer is in a ${rental} rental and returns it themselves.`;
    const differs = (f.rental_provider ?? '') !== rental
      ? ` The file says ${f.rental_provider ? providerLabel(f.rental_provider) : 'no rental'}; check the rental on the file.` : '';
    await texec(cid, `INSERT INTO ro_notes (ro_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
      [id, `Vehicle returned to the customer on ${longDate(on)}.${loanerPart} Signed by ${signer}.${differs}`,
       ctx.user.id, ctx.user.name]);

    /* ---- Picked Up, unless the file is already there or past it. */
    const current = await tqOne<MoveFrom>(cid, `
      SELECT r.status_slot, s.lane_key AS lane, s.label, s.group_id
        FROM repair_orders r LEFT JOIN statuses s ON s.slot_id = r.status_slot WHERE r.id = ?`, [id]);
    const past = current?.status_slot ? !!(await tqOne<RowDataPacket>(cid, `
      SELECT 1 FROM statuses t JOIN status_groups tg ON tg.group_id = t.group_id,
                    statuses p JOIN status_groups pg ON pg.group_id = p.group_id
      WHERE t.slot_id = ? AND p.slot_id = 'deliver.pickup'
        AND (tg.sort_order > pg.sort_order OR (tg.sort_order = pg.sort_order AND t.sort_order >= p.sort_order))`,
      [current.status_slot])) : false;
    let moved = false;
    if (current && !past) {
      const target = await tqOne<MoveTo>(cid,
        `SELECT slot_id, label, lane_key, is_terminal, owner_role, group_id FROM statuses WHERE slot_id = 'deliver.pickup'`);
      if (target) {
        await applyMove(ctx, id, current, target, undefined, 'vehicle return', req.log);
        moved = true;
      }
    }
    /* The date picked up is the date returned. A typed date on a file already
       past Picked Up is left alone. */
    const stamp = on === today ? signedAt : new Date(on + 'T12:00:00');
    await texec(cid, moved
      ? 'UPDATE repair_orders SET picked_up_at = ? WHERE id = ?'
      : 'UPDATE repair_orders SET picked_up_at = COALESCE(picked_up_at, ?) WHERE id = ?', [stamp, id]);

    await audit(cid, actorFrom(req), {
      entity: 'ro', entityId: id, roId: id, action: 'vehicle_returned',
      area: 'Repair order', label: `Vehicle returned, RO ${f.ro_number}`,
      changes: [{ field: 'Date returned', from: null, to: on }, { field: 'Rental or loaner', from: null, to: rentalLine }]
    }).catch(e => req.log.error(e));

    /* ---- anything not Good: every owner, by email. */
    if (notGood.length) {
      const owners = await ownerEmails(cid);
      const lines = [
        `${f.client_name ?? 'A customer'} answered the return survey for RO ${f.ro_number}, ${vehicleOf(f)}.`,
        '',
        ...QUESTIONS.map(q => `${q.label}: ${scores[q.key] ? SCORE_LABEL[scores[q.key]!] : 'Not answered'}`),
        `Comment: ${comment ?? 'None'}`,
        '',
        `Returned ${longDate(on)} by ${ctx.user.name}.`
      ];
      const l = letter(`Return survey: ${notGood.map(q => q.label + ' ' + SCORE_LABEL[scores[q.key]!]).join(', ')}`, lines,
        { label: 'Open the file', url: `${config.appUrl}/board.html?ro=${id}` }, null,
        'You are getting this because you are an owner of this shop and a customer did not answer Good on a return survey.');
      let sent = 0;
      for (const o of owners) {
        const r = await sendMail({ to: o.email, subject: `Return survey on RO ${f.ro_number}: not all Good`, text: l.text, html: l.html,
          shopName: shop.shopName, companyId: cid, context: 'return survey' }).catch(() => ({ ok: false }));
        if (r.ok) sent++;
      }
      await texec(cid, 'UPDATE vehicle_returns SET alerted = ? WHERE id = ?', [sent, returnId]);
    }

    return { ok: true, returnId, documentId: docId, movedToPickedUp: moved, offerReview: offer };
  });

  /** The customer's answer to "May we text you a link to leave a Google review?" */
  app.post('/api/returns/:id/review', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.returnVehicles) return reply.code(403).send({ error: 'Not permitted' });
    const cid = ctx.company!.id;
    const rid = Number((req.params as { id: string }).id);
    const yes = (req.body as { yes?: boolean } | null)?.yes === true;

    const r = await tqOne<RowDataPacket>(cid, `
      SELECT vr.id, vr.ro_id, vr.user_id, vr.review_offered, vr.review_answer,
             TIMESTAMPDIFF(MINUTE, vr.signed_at, NOW()) AS age, c.phone
        FROM vehicle_returns vr JOIN repair_orders r ON r.id = vr.ro_id
        LEFT JOIN clients c ON c.id = r.client_id WHERE vr.id = ?`, [rid]);
    /* Only the screen that made the return, only while the customer is standing there. */
    if (!r || Number(r.user_id) !== ctx.user.id || !Number(r.review_offered)) return reply.code(404).send({ error: 'Nothing to answer.' });
    if (r.review_answer) return reply.code(409).send({ error: 'Already answered.' });
    if (Number(r.age) > REVIEW_WINDOW_MIN) return reply.code(409).send({ error: 'Too long since the return was signed.' });

    await texec(cid, 'UPDATE vehicle_returns SET review_answer = ? WHERE id = ? AND review_answer IS NULL', [yes ? 'yes' : 'no', rid]);
    if (!yes) return { ok: true, sent: false };

    const roId = Number(r.ro_id);
    const facts = await fileFacts(cid, roId);
    const t = await tqOne<RowDataPacket>(cid, "SELECT body FROM sms_templates WHERE trigger_key = 'review' AND enabled = 1");
    const url = await tqOne<RowDataPacket>(cid, "SELECT setting_value FROM shop_settings WHERE setting_key = 'google_review_url'");
    if (!facts || !t || !url || !r.phone || !(await reviewReady(cid, String(r.phone)))) {
      return { ok: true, sent: false, reason: 'Texting is not available for this customer.' };
    }
    const body = fill(String(t.body), { ...facts, reviewLink: String(url.setting_value).trim() });
    const s = await sendSms(cid, String(r.phone), body, {
      purpose: 'requested', roId, sentBy: ctx.user.id, sentByName: ctx.user.name, triggerKey: 'review'
    });
    await texec(cid, 'UPDATE vehicle_returns SET review_sms_id = ? WHERE id = ?', [s.id ?? null, rid]);
    return { ok: true, sent: s.ok, reason: s.ok ? null : s.reason };
  });
}
