import { FastifyInstance, FastifyReply } from 'fastify';
import { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import sharp from 'sharp';
import { tq, tqOne, texec, withTenantTx } from '../db/tenant';
import { capsAt, companyFeatures, requireCompany, Ctx } from '../middleware/context';
import { mayReadLeads } from '../permissions';
import { mayTouch } from './ro';
import { actorFrom } from './audit';
import { audit } from '../lib/audit';
import { taggablePeople } from '../lib/mentions';
import { groupOf, shopsInGroup } from '../lib/locations';
import { reconcile } from '../lib/pay';
import { signatureJpeg } from '../lib/signature';
import { fileExists, readStream, removeFile, storageKey, writeBuffer, absolutePath } from '../lib/storage';
import { enqueueDerivative } from '../queue';
import { makeDerivatives } from '../jobs/derivatives';
import { sendSms, smsReady } from '../lib/sms';
import { letter, sendMail } from '../lib/mail';
import { unsubscribeUrl } from '../lib/suppression';
import {
  answersToFile, buildPdf, carOf, customerLink, emailOk, FORM_KEY, formProblem, LINK_DAYS, LOGO_KEY, logSend, pdfKey, phoneText,
  readAnswers, readDraft, readLink, RENTALS, savedForm, shownForm, WorkOrder
} from '../lib/workorder';
import fsp from 'node:fs/promises';

/**
 * Work orders signed on a phone: web/sign.html, the panel on a lead and a file
 * (web/work-order.js), the shop's form (Admin), and the customer's own link.
 * Built 29 Dec 2026, a0.8.39.
 */

export interface Subject { leadId: number | null; roId: number | null; on: 'lead' | 'ro'; lead: RowDataPacket | null; ro: RowDataPacket | null }

const PDF_NAME = 'Signed repair order.pdf';
export const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
export const ymdIn = (tz: string, d = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

/** The lead or file being asked about, once the person is allowed near it. */
export async function subject(ctx: Ctx, reply: FastifyReply, q: { lead?: unknown; ro?: unknown }, write: boolean, what = 'work order'): Promise<Subject | null> {
  const cid = ctx.company!.id;
  const no = (code: number, error: string) => { void reply.code(code).send({ error }); return null; };
  let roId = Number(q.ro) || null, leadId = Number(q.lead) || null;
  const on = roId ? 'ro' : 'lead';
  if (write && !ctx.caps.signWorkOrders) return no(403, `Your role cannot have a customer sign a ${what}.`);
  if (roId) {
    if (!write && !ctx.caps.viewPaperwork && !ctx.caps.signWorkOrders) return no(403, 'Not permitted');
    if (!await mayTouch(ctx, roId)) return no(403, 'Not your file');
    leadId = Number((await tqOne<RowDataPacket>(cid, 'SELECT id FROM leads WHERE ro_id = ? AND deleted_at IS NULL', [roId]))?.id) || null;
  } else if (leadId) {
    if (!mayReadLeads(ctx.caps) && !ctx.caps.signWorkOrders) return no(403, 'Not permitted');
  } else return no(400, 'Pick a lead or a file.');

  const lead = leadId ? await tqOne<RowDataPacket>(cid, 'SELECT * FROM leads WHERE id = ?', [leadId]) : null;
  if (on === 'lead') {
    if (!lead) return no(404, 'No such lead');
    roId = Number(lead.ro_id) || null;
  }
  const ro = roId ? await tqOne<RowDataPacket>(cid, `
    SELECT r.id, r.ro_number, r.voided_at, r.closed_at, r.moved_to_company_id, r.claim_number, r.policy_number,
           DATE_FORMAT(r.date_of_loss, '%Y-%m-%d') AS date_of_loss, r.deductible_cents, r.rental_provider,
           c.kind, c.name, c.phone, c.email, c.address, c.city, c.state, c.zip, i.name AS insurer,
           v.vin, v.year, v.make, v.model, v.color, v.plate, v.mileage
      FROM repair_orders r LEFT JOIN clients c ON c.id = r.client_id LEFT JOIN clients i ON i.id = r.insurer_client_id
      LEFT JOIN vehicles v ON v.id = r.vehicle_id WHERE r.id = ?`, [roId]) : null;
  if (on === 'ro' && !ro) return no(404, 'No such repair order');
  if (write) {
    if ((on === 'lead' && lead!.moved_to_company_id) || ro?.moved_to_company_id) return no(409, 'This was moved to another location. Work on it there.');
    if (on === 'lead' && lead!.deleted_at) return no(409, 'That lead is deleted. Restore it first.');
    if (ro?.voided_at) return no(409, 'That file is voided.');
    if (ro?.closed_at) return no(409, 'That file is closed.');
  }
  return { leadId, roId, on, lead, ro };
}

/** The other shops in the group where this person is an admin. */
export async function adminLocations(userId: number, cid: number): Promise<Array<{ id: number; name: string }>> {
  const g = await groupOf(cid);
  if (!g) return [];
  const out: Array<{ id: number; name: string }> = [];
  for (const s of await shopsInGroup(g.id)) {
    if (Number(s.id) !== cid && (await capsAt(userId, Number(s.id))).admin) out.push({ id: Number(s.id), name: String(s.name) });
  }
  return out;
}

export const putSetting = (cid: number, k: string, v: string) => texec(cid,
  'INSERT INTO shop_settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)', [k, v]);

export const smsOn = async (cid: number) => (await companyFeatures(cid)).includes('sms') && await smsReady(cid);

type Row = RowDataPacket & { id: number; lead_id: number | null; ro_id: number | null; data: string; signer_name: string; signed_at: Date; copy_text: number };

/** Text or email the customer their copy. `asked` is the customer tapping for it on this work order. */
async function toCustomer(cid: number, w: Row, how: 'text' | 'email', asked: boolean, user: { id: number; name: string }) {
  const d = JSON.parse(w.data) as WorkOrder, form = await shownForm(cid), url = customerLink(cid, w.id);
  let out: { ok: boolean; reason: string | null };
  if (how === 'text') {
    const s = await sendSms(cid, d.phone,
      `${form.name}: here is your signed copy of the repair order for your ${carOf(d)}. ${url} The link works for ${LINK_DAYS} days.`,
      { purpose: asked ? 'requested' : 'transactional', roId: w.ro_id, sentBy: user.id, sentByName: user.name, triggerKey: 'work_order' });
    out = { ok: s.ok, reason: s.reason };
  } else {
    if (!d.email) return { ok: false, reason: 'There is no email address on it.' };
    const l = letter('Your signed repair order', [
      `Here is your signed copy of the repair order for your ${carOf(d)}. It is attached to this email.`,
      `You can also open it with the button below for ${LINK_DAYS} days.`,
      `Questions? Call ${form.name} at ${form.phone}.`
    ], { label: 'Open the signed copy', url }, unsubscribeUrl(cid, 'email', d.email));
    out = await mailSigned(cid, await pdfKey(cid, w.id), PDF_NAME, d.email, `Your signed repair order, ${form.name}`, l, form.name, 'signed work order');
  }
  await logSend(cid, w, out.ok
    ? `Signed work order ${how === 'text' ? 'texted' : 'emailed'} to the customer at ${how === 'text' ? phoneText(d.phone) : d.email}.`
    : `The signed work order was not ${how === 'text' ? 'texted' : 'emailed'} to the customer. ${out.reason ?? ''}`.trim(), user);
  return out;
}

/** Email somebody a signed PDF. */
export async function mailSigned(cid: number, key: string | null, filename: string, to: string, subjectLine: string, l: { text: string; html: string }, shopName: string, context: string) {
  if (!key || !await fileExists(key)) return { ok: false, reason: 'The PDF could not be found.' };
  const r = await sendMail({ to, subject: subjectLine, text: l.text, html: l.html, shopName, companyId: cid, context,
    attachments: [{ filename, content: await fsp.readFile(absolutePath(key)) }] });
  return { ok: r.ok, reason: r.ok ? null : r.error ?? 'It did not send.' };
}

/** Show or download a signed PDF. `name` is without the extension. */
export async function sendSigned(reply: FastifyReply, key: string | null, name: string, download: boolean) {
  if (!key || !await fileExists(key)) return reply.code(404).send({ error: 'The PDF could not be found.' });
  reply.header('content-type', 'application/pdf');
  reply.header('content-disposition', `${download ? 'attachment' : 'inline'}; filename="${name.replace(/[^A-Za-z0-9 .-]/g, '')}.pdf"`);
  reply.header('cache-control', 'private, no-store');
  return reply.send(readStream(key));
}

/** The page behind a customer's link. */
export const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><style>body{margin:0;background:#fff;color:#1b1f27;font:400 17px/1.5 system-ui,-apple-system,sans-serif}main{max-width:480px;margin:0 auto;padding:32px 20px}
h1{font-size:23px;line-height:1.3;margin:0 0 10px}p{margin:0 0 14px;color:#4b5363}a.b{display:block;text-align:center;background:#1f4fbf;color:#fff;font-weight:600;text-decoration:none;border-radius:12px;padding:15px;margin:22px 0}
a{color:#1f4fbf}a:focus-visible{outline:3px solid #1f4fbf;outline-offset:3px}</style></head><body><main>${body}</main></body></html>`;

export async function logoPicture(logo: string): Promise<{ jpeg: Buffer; w: number; h: number } | null> {
  if (!logo) return null;
  const jpeg = Buffer.from(logo, 'base64');
  const m = await sharp(jpeg).metadata().catch(() => null);
  return m?.width && m.height ? { jpeg, w: m.width, h: m.height } : null;
}

export async function registerWorkOrders(app: FastifyInstance): Promise<void> {

  /* --------------------------------------------------------- signing one */

  /** What the signing screen starts with. */
  app.get('/api/work-order/start', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const cid = ctx.company!.id;
    const fresh = (req.query as { new?: string }).new === '1', like = fresh ? Number((req.query as { like?: string }).like) || 0 : 0;
    if (fresh && (!ctx.caps.signWorkOrders || !ctx.caps.manageLeads)) return reply.code(403).send({ error: 'Your role cannot write up a new customer.' });
    /* Another vehicle for a customer already on a lead: who they are and who insures them, and nothing about the car. */
    const s: Subject | null = like ? await subject(ctx, reply, { lead: like }, false) : fresh ? { leadId: null, roId: null, on: 'lead', lead: null, ro: null }
      : await subject(ctx, reply, req.query as { lead?: string; ro?: string }, true);
    if (!s) return reply;
    const form = await shownForm(cid);
    const problem = formProblem(form);
    if (problem) return reply.code(409).send({ error: problem });

    const past = fresh ? [] : await tq<Row[]>(cid, `SELECT id, data, signer_name, signed_at, user_name FROM work_orders
      WHERE ${s.leadId && s.roId ? '(lead_id = ? OR ro_id = ?)' : s.roId ? 'ro_id = ?' : 'lead_id = ?'} ORDER BY id DESC`,
      [s.leadId, s.roId].filter(Boolean));
    const { lead: l, ro: r } = s;
    const money = (c: unknown) => c === null || c === undefined ? '' : (Number(c) / 100).toFixed(2);
    /* Filled in and not signed yet beats what was signed before it. Only that one keeps its promises answer. */
    const kept = s.leadId ? await tqOne<RowDataPacket>(cid, 'SELECT data, started FROM work_order_drafts WHERE lead_id = ? AND data IS NOT NULL', [s.leadId]) : null;
    const draft = kept ? JSON.parse(String(kept.data)) as Record<string, string> : null, begun = !!kept && Number(kept.started) === 1;
    const was = past.length ? JSON.parse(past[0].data) as Partial<WorkOrder> : null;
    const old: Record<string, unknown> | null = draft ?? (was && { ...was, deductible: money(was.deductible), due: money(was.due), rentalDay: money(was.rentalDay), rentalMax: money(was.rentalMax) });
    const first = (...v: unknown[]) => String(v.find(x => x !== null && x !== undefined && String(x).trim() !== '') ?? '');
    const retail = r && r.kind !== 'wholesale' ? r : null;
    const promises = s.roId ? await tq<RowDataPacket[]>(cid, 'SELECT body FROM ro_promises WHERE ro_id = ? ORDER BY id', [s.roId]) : [];
    /* A lead can have its drop-off booked or moved from here. A file's is on the schedule. */
    const canBook = (fresh || !s.roId) && ctx.caps.manageLeads;
    const drop = canBook && s.leadId && !like ? await tqOne<RowDataPacket>(cid, `
      SELECT id, DATE_FORMAT(starts_at, '%Y-%m-%d') AS day, DATE_FORMAT(starts_at, '%H:%i') AS time, at_customer = 1 AS theirs, at_address FROM appointments
       WHERE lead_id = ? AND kind = 'drop' AND cancelled_at IS NULL AND starts_at >= CURDATE() ORDER BY starts_at LIMIT 1`, [s.leadId]) : null;
    /* The file first, because it is what the shop has been correcting. */
    const out = {
      canBook, drop, dropTbd: !like && !!Number(l?.drop_tbd), taggable: canBook ? await taggablePeople(cid) : [],
      canAdd: ctx.caps.signWorkOrders && ctx.caps.manageLeads && ctx.features.has('msales'), like: like || null,
      on: s.on, leadId: fresh ? null : s.leadId, roId: fresh ? null : s.roId,
      ref: fresh ? 'New customer' : r ? `RO ${r.ro_number}` : l ? `Lead ${l.lead_number}` : 'New customer', shop: ctx.company!.name, leads: ctx.features.has('leads') && ctx.caps.viewLeads,
      staff: ctx.user.name, canText: await smsOn(cid), rentals: RENTALS,
      earlier: past.map(p => ({ by: p.signer_name, at: p.signed_at })),
      form: { title: form.title, name: form.name, fed: form.fed, address: form.address, phone: form.phone, logo: form.logo ? `data:image/jpeg;base64,${form.logo}` : '', blocks: form.blocks, hash: form.hash },
      values: {
        name: first(retail?.name, draft?.name, [l?.first_name, l?.last_name].filter(Boolean).join(' '), old?.name),
        phone: first(retail?.phone, l?.phone, old?.phone), email: first(retail?.email, l?.email, old?.email),
        street: first(retail?.address, l?.address, old?.street), city: first(retail?.city, l?.city, old?.city),
        state: first(retail?.state, l?.addr_state, old?.state), zip: first(retail?.zip, l?.zip, old?.zip),
        /* Only used when the VIN lookup is down. */
        year: first(r?.year, old?.year), make: first(r?.make, old?.make), model: first(r?.model, old?.model),
        vin: first(r?.vin, old?.vin), color: first(r?.color, old?.color), plate: first(r?.plate, old?.plate), miles: first(r?.mileage, old?.miles),
        /* A lead has always said who pays, but it starts at cash, so only insurance is taken from it. */
        pay: first(old?.pay, r?.policy_number || r?.claim_number || r?.insurer || l?.payer === 'insurance' ? 'insurance' : ''),
        insurer: first(r?.insurer, old?.insurer), policy: first(r?.policy_number, old?.policy), claim: first(r?.claim_number, old?.claim),
        lossDate: first(r?.date_of_loss, old?.lossDate),
        deductible: first(Number(r?.deductible_cents) ? money(r!.deductible_cents) : '', old?.deductible), due: first(old?.due),
        rental: first(r?.rental_provider, old?.rental), rentalNo: first(old?.rentalNo), rentalDay: first(old?.rentalDay), rentalMax: first(old?.rentalMax),
        note: first(old?.note, l?.damage_note), dateIn: fresh ? '' : first(old?.dateIn, begun ? '' : ymdIn(ctx.company!.timezone || 'America/Chicago')),
        promised: promises.length ? 'yes' : first(draft?.promised), promises: promises.length ? promises.map(p => p.body).join('\n') : first(draft?.promises)
      }
    };
    if (like) {
      out.earlier = [];
      const keep = ['name', 'phone', 'email', 'street', 'city', 'state', 'zip', 'pay', 'insurer', 'policy'], v = out.values as Record<string, string>;
      for (const k of Object.keys(v)) if (!keep.includes(k)) v[k] = '';
    }
    return out;
  });

  /** Staff finish their part: every answer is checked here before the phone is handed over. */
  app.post('/api/work-order/check', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.signWorkOrders) return reply.code(403).send({ error: 'Not permitted' });
    const got = readAnswers((req.body ?? {}) as Record<string, unknown>);
    return 'ok' in got ? { ok: true } : reply.code(400).send(got);
  });

  /** Keep what is filled in on a lead, finished or not. Signing it clears this. */
  app.post('/api/work-order/draft', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const b = (req.body ?? {}) as { lead?: number; answers?: Record<string, unknown>; dropTbd?: boolean };
    const s = await subject(ctx, reply, { lead: b.lead }, true);
    if (!s) return reply;
    const d = readDraft(b.answers ?? {});
    const space = (d.name ?? '').lastIndexOf(' ');
    const phone = (d.phone ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
    await withTenantTx(ctx.company!.id, async c => {
      await c.query('INSERT INTO work_order_drafts (lead_id, data, user_name) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE data = VALUES(data), user_name = VALUES(user_name), started = 1',
        [s.leadId, JSON.stringify(d), ctx.user.name]);
      /* A corrected name, phone or address is the lead's own. Something half typed is not taken. */
      await c.query(`UPDATE leads SET first_name = COALESCE(?, first_name), last_name = COALESCE(?, last_name), phone = COALESCE(?, phone), email = COALESCE(?, email),
          address = COALESCE(?, address), city = COALESCE(?, city), addr_state = COALESCE(?, addr_state), zip = COALESCE(?, zip), vehicle_text = COALESCE(?, vehicle_text), drop_tbd = COALESCE(?, drop_tbd) WHERE id = ?`,
        [space > 0 ? d.name.slice(0, space).slice(0, 80) : null, space > 0 ? d.name.slice(space + 1).slice(0, 80) : null, phone.length === 10 ? phone : null,
         d.email && emailOk(d.email) ? d.email : null, d.street?.slice(0, 190) ?? null, d.city?.slice(0, 90) ?? null,
         d.state?.length === 2 ? d.state.toUpperCase() : null, /^\d{5}(-\d{4})?$/.test(d.zip ?? '') ? d.zip : null,
         d.year && d.make && d.model ? `${d.year} ${d.make} ${d.model}`.slice(0, 160) : null, typeof b.dropTbd === 'boolean' ? Number(b.dropTbd) : null, s.leadId]);
    });
    return { ok: true };
  });

  app.post('/api/work-order', { bodyLimit: 1_500_000 }, async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const cid = ctx.company!.id, user = { id: ctx.user.id, name: ctx.user.name };
    const b = (req.body ?? {}) as { lead?: number; ro?: number; key?: string; hash?: string; answers?: Record<string, unknown>;
      initials?: string; signer?: string; signature?: string; text?: boolean; email?: boolean };
    const s = await subject(ctx, reply, b, true);
    if (!s) return reply;

    const key = String(b.key ?? '');
    if (!/^[A-Za-z0-9-]{16,40}$/.test(key)) return reply.code(400).send({ error: 'Reload the page and try again.' });
    /* The answer to the first press was lost on the way back. It is already saved. */
    const done = async () => {
      const w = await tqOne<RowDataPacket>(cid, 'SELECT id FROM work_orders WHERE sign_key = ? AND user_id = ?', [key, user.id]);
      return w ? { ok: true, id: Number(w.id), again: true, sent: [] } : null;
    };
    const already = await done();
    if (already) return already;

    const form = await shownForm(cid);
    const problem = formProblem(form);
    if (problem) return reply.code(409).send({ error: problem });
    if (b.hash !== form.hash) return reply.code(409).send({ error: 'The shop changed the work order while this was open. Reload the page so the customer reads the current one.' });
    const got = readAnswers(b.answers ?? {});
    if (!('ok' in got)) return reply.code(400).send(got);
    const d = got.ok;
    const signer = String(b.signer ?? '').replace(/\s+/g, ' ').trim();
    if (!/\S+\s+\S+/.test(signer) || signer.length > 120) return reply.code(400).send({ error: 'Type your first and last name.' });
    const initials = String(b.initials ?? '').trim().toUpperCase();
    const needs = form.blocks.some(x => x.kind === 'initial');
    if (needs && !/^\p{L}[\p{L}.\s-]{0,7}$/u.test(initials)) return reply.code(400).send({ error: 'Add your initials.' });
    if (b.email && !d.email) return reply.code(400).send({ error: 'There is no email address on the work order.' });
    const sig = await signatureJpeg(b.signature);

    const tz = ctx.company!.timezone || 'America/Chicago', at = new Date();
    const logo = await logoPicture(form.logo);
    const signedDay = at.toLocaleDateString('en-US', { timeZone: tz, month: '2-digit', day: '2-digit', year: 'numeric' });
    const ref = s.ro ? `RO ${s.ro.ro_number}` : `Lead ${s.lead!.lead_number}`;
    const pdf = buildPdf({ form, d, initials, signer, sig, logo, by: user.name, ref, signedDay,
      signedText: at.toLocaleString('en-US', { timeZone: tz, month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) });

    const leadKey = s.leadId ? storageKey(cid, 'pdf') : null, roKey = s.roId ? storageKey(cid, 'pdf') : null;
    const keys = [leadKey, roKey].filter(Boolean) as string[];
    const label = `Signed work order, ${signer}, ${signedDay.replace(/\//g, '-')}`.slice(0, 190);
    let saved: { id: number; docId: number | null; money: boolean };
    try {
      for (const k of keys) await writeBuffer(k, pdf.buf);
      saved = await withTenantTx(cid, async c => {
        /* First, so a second press waits here and then fails on the key. */
        const [w] = await c.query<ResultSetHeader>(`
          INSERT INTO work_orders (lead_id, ro_id, signed_on, data, wording, initials, signer_name, signed_at, copy_text, copy_email, sign_key, user_id, user_name)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [s.leadId, s.roId, s.on, JSON.stringify(d),
           JSON.stringify({ title: form.title, name: form.name, fed: form.fed, address: form.address, phone: form.phone, wording: form.wording }),
           needs ? initials : null, signer, at, b.text ? 1 : 0, b.email ? 1 : 0, key, user.id, user.name]);
        let docId: number | null = null, leadDoc: number | null = null, money = false;
        if (roKey) {
          const [x] = await c.query<ResultSetHeader>(`
            INSERT INTO documents (ro_id, doc_type, label, storage_key, thumb_state, mime_type, is_image, is_pdf, page_count, size_bytes, is_money_doc, uploaded_by, uploaded_name)
            VALUES (?, 'work_order', ?, ?, 'pending', 'application/pdf', 0, 1, ?, ?, 0, ?, ?)`,
            [s.roId, label, roKey, pdf.pages, pdf.buf.length, user.id, user.name]);
          docId = x.insertId;
          money = await answersToFile(c, s.roId!, d, true, user);
        }
        if (s.leadId) await c.query('UPDATE work_order_drafts SET data = NULL WHERE lead_id = ?', [s.leadId]);
        if (leadKey) {
          const [x] = await c.query<ResultSetHeader>(`
            INSERT INTO lead_documents (lead_id, label, storage_key, mime_type, size_bytes, uploaded_by, uploaded_name, ro_document_id)
            VALUES (?, ?, ?, 'application/pdf', ?, ?, ?, ?)`, [s.leadId, label, leadKey, pdf.buf.length, user.id, user.name, docId]);
          leadDoc = x.insertId;
          const at2 = d.name.lastIndexOf(' ');
          await c.query(`
            UPDATE leads SET first_name = ?, last_name = ?, phone = ?, email = COALESCE(?, email), address = ?, city = ?, addr_state = ?, zip = ?,
                   vehicle_text = ?, damage_note = COALESCE(NULLIF(damage_note, ''), ?), payer = IF(state = 'estimate_sent', payer, ?) WHERE id = ?`,
            [d.name.slice(0, at2).slice(0, 80), d.name.slice(at2 + 1).slice(0, 80), d.phone, d.email || null, d.street, d.city, d.state, d.zip,
             carOf(d).slice(0, 160), d.note || null, d.pay === 'insurance' ? 'insurance' : 'cash', s.leadId]);
          await c.query("INSERT INTO lead_events (lead_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)",
            [s.leadId, `Work order signed by ${signer}. ${d.promises ? `Promised: ${d.promises.split('\n').join('; ')}.` : 'No promises.'}`, user.id, user.name]);
        }
        await c.query('UPDATE work_orders SET lead_document_id = ?, document_id = ? WHERE id = ?', [leadDoc, docId, w.insertId]);
        return { id: w.insertId, docId, money };
      });
    } catch (e) {
      for (const k of keys) await removeFile(k);
      if ((e as { code?: string }).code === 'ER_DUP_ENTRY') { const was = await done(); if (was) return was; }
      throw e;
    }

    if (saved.docId && !(await enqueueDerivative({ companyId: cid, documentId: saved.docId }))) {
      await makeDerivatives({ companyId: cid, documentId: saved.docId }).catch(e => req.log.error({ err: e }, 'work order thumb'));
    }
    if (saved.money) await reconcile(cid, s.roId!, `deductible set from the signed work order by ${user.name}`).catch(e => req.log.error(e));
    await audit(cid, actorFrom(req), {
      entity: s.on === 'ro' ? 'ro' : 'lead', entityId: (s.on === 'ro' ? s.roId : s.leadId)!, roId: s.roId ?? undefined,
      action: 'work_order_signed', area: s.on === 'ro' ? 'Repair order' : 'Lead', label: `Work order signed by ${signer}, ${ref}`,
      changes: [{ field: 'Work order', from: null, to: label }]
    }).catch(e => req.log.error(e));

    const sent: Array<{ how: string; ok: boolean; reason: string | null }> = [];
    const w = await tqOne<Row>(cid, 'SELECT * FROM work_orders WHERE id = ?', [saved.id]);
    for (const how of ['text', 'email'] as const) {
      if (!b[how]) continue;
      const r = await toCustomer(cid, w!, how, true, user).catch(e => { req.log.error(e); return { ok: false, reason: 'It did not send.' }; });
      sent.push({ how, ...r });
    }
    return { ok: true, id: saved.id, sent };
  });

  /* ---------------------------------------------------- on a lead or file */

  app.get('/api/work-orders', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const cid = ctx.company!.id;
    const s = await subject(ctx, reply, req.query as { lead?: string; ro?: string }, false);
    if (!s) return reply;
    const rows = await tq<Row[]>(cid, `SELECT id, data, signer_name, signed_at, user_name FROM work_orders WHERE ${s.on === 'ro' ? 'ro_id' : 'lead_id'} = ? ORDER BY id DESC`,
      [s.on === 'ro' ? s.roId : s.leadId]);
    const open = !(s.on === 'lead' ? s.lead!.moved_to_company_id || s.lead!.deleted_at : s.ro!.moved_to_company_id);
    const waiting = s.leadId ? await tqOne<RowDataPacket>(cid, 'SELECT user_name FROM work_order_drafts WHERE lead_id = ? AND data IS NOT NULL AND started = 1', [s.leadId]) : null;
    return {
      canAdd: s.on === 'lead' && open && ctx.caps.signWorkOrders && ctx.caps.manageLeads && ctx.features.has('msales'),
      waiting: waiting ? { staff: waiting.user_name } : null,
      canSign: ctx.caps.signWorkOrders && open && !s.ro?.voided_at && !s.ro?.closed_at,
      canSend: ctx.caps.signWorkOrders && open, canText: await smsOn(cid),
      signed: rows.map(r => {
        const d = JSON.parse(r.data) as Partial<WorkOrder>;
        return { id: r.id, by: r.signer_name, at: r.signed_at, staff: r.user_name,
          phone: ctx.caps.signWorkOrders && d.phone ? phoneText(d.phone) : '', email: ctx.caps.signWorkOrders ? d.email ?? '' : '', insurer: d.insurer ?? '' };
      })
    };
  });

  /** One signed work order, for somebody who can see the lead or the file it is on. */
  async function one(ctx: Ctx, reply: FastifyReply, id: number, write: boolean): Promise<Row | null> {
    const w = await tqOne<Row>(ctx.company!.id, 'SELECT * FROM work_orders WHERE id = ?', [id]);
    if (!w) { void reply.code(404).send({ error: 'No such work order' }); return null; }
    if (write && !ctx.caps.signWorkOrders) { void reply.code(403).send({ error: 'Not permitted' }); return null; }
    if (write) {
      const gone = await tqOne<RowDataPacket>(ctx.company!.id, `
        SELECT 1 AS x FROM repair_orders WHERE id = ? AND moved_to_company_id IS NOT NULL
        UNION SELECT 1 FROM leads WHERE id = ? AND moved_to_company_id IS NOT NULL`, [w.ro_id, w.lead_id]);
      if (gone) { void reply.code(409).send({ error: 'This was moved to another location. Work on it there.' }); return null; }
    }
    if (w.lead_id && mayReadLeads(ctx.caps)) return w;
    if (w.ro_id && (ctx.caps.viewPaperwork || ctx.caps.signWorkOrders) && await mayTouch(ctx, Number(w.ro_id))) return w;
    if (w.lead_id && !w.ro_id && ctx.caps.signWorkOrders) return w;
    void reply.code(403).send({ error: 'Not permitted' });
    return null;
  }

  const pdfOut = async (reply: FastifyReply, cid: number, w: { id: number; signer_name: string }, download: boolean) =>
    sendSigned(reply, await pdfKey(cid, w.id), `Signed work order ${w.signer_name}`, download);

  app.get('/api/work-orders/:id/pdf', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const w = await one(ctx, reply, Number((req.params as { id: string }).id), false);
    if (!w) return reply;
    return pdfOut(reply, ctx.company!.id, w, (req.query as { download?: string }).download === '1');
  });

  app.post('/api/work-orders/:id/send', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const cid = ctx.company!.id, user = { id: ctx.user.id, name: ctx.user.name };
    const w = await one(ctx, reply, Number((req.params as { id: string }).id), true);
    if (!w) return reply;
    const b = (req.body ?? {}) as { to?: string; address?: string };
    if (b.to === 'text' || b.to === 'email') {
      /* The customer tapped for a text of this one, so sending it again is the same request. */
      const r = await toCustomer(cid, w, b.to, Number(w.copy_text) === 1, user);
      return r.ok ? { ok: true } : reply.code(409).send({ error: r.reason ?? 'It did not send.' });
    }
    if (b.to !== 'insurer') return reply.code(400).send({ error: 'Pick who to send it to.' });
    const address = String(b.address ?? '').trim();
    if (!emailOk(address)) return reply.code(400).send({ error: 'That email address is not complete.' });
    const d = JSON.parse(w.data) as WorkOrder, form = await shownForm(cid);
    const l = letter('Signed repair authorization', [
      `Attached is the signed work order for ${d.name}, ${carOf(d)}, VIN ${d.vin}.`,
      ...[d.claim && `Claim number: ${d.claim}`, d.policy && `Policy number: ${d.policy}`, d.lossDate && `Date of loss: ${d.lossDate.slice(5, 7)}/${d.lossDate.slice(8)}/${d.lossDate.slice(0, 4)}`].filter(Boolean) as string[],
      `${form.name}, ${form.phone}`
    ], undefined, null, `You are getting this because ${form.name} is repairing this vehicle.`);
    const r = await mailSigned(cid, await pdfKey(cid, w.id), PDF_NAME, address, `Signed work order: ${d.name}${d.claim ? `, claim ${d.claim}` : ''}`, l, form.name, 'signed work order to insurer');
    await logSend(cid, w, r.ok ? `Signed work order emailed to the insurance company at ${address}.`
      : `The signed work order was not emailed to ${address}. ${r.reason ?? ''}`.trim(), user);
    return r.ok ? { ok: true } : reply.code(409).send({ error: r.reason });
  });

  /* ---------------------------------------------- the customer's own link */

  /** Public. The signature on the link is the authority, and it stops after 30 days. */
  async function linked(code: string): Promise<{ cid: number; w: Row } | null> {
    const l = readLink(code);
    if (!l) return null;
    const w = await tqOne<Row>(l.cid, 'SELECT * FROM work_orders WHERE id = ?', [l.id]).catch(() => null);
    if (!w || !w.signer_name) return null;
    const key = await pdfKey(l.cid, w.id);
    return key && await fileExists(key) ? { cid: l.cid, w } : null;
  }
  app.get('/w/:code', async (req, reply) => {
    const code = (req.params as { code: string }).code;
    reply.type('text/html').header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');
    const got = await linked(code);
    if (!got) {
      return reply.code(404).send(page('This link has stopped working', `<h1>This link has stopped working</h1>
        <p>Links to a signed repair order work for ${LINK_DAYS} days. Call the shop and ask them to send it again.</p>`));
    }
    const d = JSON.parse(got.w.data) as WorkOrder, form = await shownForm(got.cid);
    return page(`Your signed repair order, ${form.name}`, `<h1>Your signed repair order</h1><p>${esc(form.name)}<br>${esc(carOf(d))}</p>
      <a class="b" href="/w/${esc(code)}/pdf">Open the signed copy (PDF)</a><p>Save or print it if you want to keep it. This link works for ${LINK_DAYS} days after it was sent.</p>
      <p>Questions? Call <a href="tel:${esc(form.phone.replace(/[^\d+]/g, ''))}">${esc(form.phone)}</a>.</p>`);
  });
  app.get('/w/:code/pdf', async (req, reply) => {
    reply.header('referrer-policy', 'no-referrer');
    const got = await linked((req.params as { code: string }).code);
    if (!got) return reply.code(404).send({ error: 'This link has stopped working. Call the shop and ask them to send it again.' });
    return pdfOut(reply, got.cid, got.w, false);
  });

  /* -------------------------------------------------------- the shop's form */

  app.get('/api/config/work-order', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.admin) return reply.code(403).send({ error: 'Owner only' });
    return { ...await savedForm(ctx.company!.id), shopName: ctx.company!.name, locations: await adminLocations(ctx.user.id, ctx.company!.id) };
  });

  app.put('/api/config/work-order', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.caps.admin) return reply.code(403).send({ error: 'Owner only' });
    const cid = ctx.company!.id;
    const b = (req.body ?? {}) as { title?: string; name?: string; fed?: string; wording?: string; address?: string; phone?: string; logo?: string | null; alsoAt?: number[] };
    const t = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);
    const form = { title: t(b.title, 80), name: t(b.name, 120), fed: t(b.fed, 20), wording: String(b.wording ?? '').replace(/\r\n?/g, '\n').trim() };
    const address = t(b.address, 190), phone = t(b.phone, 32);
    if (!form.wording) return reply.code(400).send({ error: 'Paste the wording the customer agrees to.' });
    if (!address || !phone) return reply.code(400).send({ error: 'Enter this location\u2019s address and phone number.' });
    const json = JSON.stringify(form);
    if (Buffer.byteLength(json) > 60000) return reply.code(400).send({ error: 'The wording is too long.' });

    /* undefined keeps the logo there is, an empty string takes it off. */
    let logo: string | undefined;
    if (b.logo === '') logo = '';
    else if (b.logo) {
      const m = /^data:image\/(?:png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(b.logo);
      if (!m) return reply.code(400).send({ error: 'The logo has to be a PNG or JPEG picture.' });
      try {
        for (const q of [88, 75, 60, 40]) {
          logo = (await sharp(Buffer.from(m[1], 'base64'), { limitInputPixels: 40_000_000 }).flatten({ background: '#ffffff' })
            .resize({ width: 680, height: 240, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: q }).toBuffer()).toString('base64');
          if (logo.length < 60000) break;
        }
      } catch { return reply.code(400).send({ error: 'That picture could not be read.' }); }
      if (!logo || logo.length >= 60000) return reply.code(400).send({ error: 'That logo is too detailed. Use a smaller picture.' });
    }
    const was = await savedForm(cid);
    await putSetting(cid, FORM_KEY, json);
    await putSetting(cid, 'shop_address', address);
    await putSetting(cid, 'shop_phone', phone);
    if (logo !== undefined) await putSetting(cid, LOGO_KEY, logo);
    const note = async (id: number, before: { wording: string }) => audit(id, actorFrom(req), {
      entity: 'setting', entityId: 0, action: 'work_order_form', area: 'Setup', label: 'Work order form saved',
      changes: [{ field: 'Wording', from: before.wording || null, to: form.wording }]
    }).catch(e => req.log.error(e));
    await note(cid, was);

    /* The address and phone are each location's own and are never copied. */
    const allowed = new Map((await adminLocations(ctx.user.id, cid)).map(l => [l.id, l.name]));
    const elsewhere: Array<{ name: string; needsAddress: boolean }> = [];
    const mark = logo ?? was.logo;
    for (const id of new Set((Array.isArray(b.alsoAt) ? b.alsoAt : []).map(Number))) {
      const name = allowed.get(id);
      if (!name) continue;
      const there = await savedForm(id);
      await putSetting(id, FORM_KEY, json);
      await putSetting(id, LOGO_KEY, mark);
      await note(id, there);
      elsewhere.push({ name, needsAddress: !there.address || !there.phone });
    }
    return { ok: true, elsewhere };
  });
}
