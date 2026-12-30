import { FastifyInstance } from 'fastify';
import { RowDataPacket } from 'mysql2/promise';
import { texec, tq, tqOne } from '../db/tenant';
import { Ctx, requireCompany } from '../middleware/context';
import { mayBook, mayReadLeads } from '../permissions';
import { confirmations, consentGiven, readAnswerLink, scopeOf, setAnswer, tellSoon } from '../lib/confirm';
import { consentText, mayContact, normalise, recordConsent } from '../lib/consent';
import { suppressionState } from '../lib/suppression';
import { leadForNumber, sendSms, smsReady, smsSummary } from '../lib/sms';
import { fileFacts } from '../lib/sms-status';
import { audit } from '../lib/audit';
import { actorFrom } from './audit';
import { scrubLead } from './leads';
import { mayTouch } from './ro';

/**
 * Texting a customer whose car has no file yet, from the lead or from the
 * appointment, and whether they have confirmed. Built 30 Dec 2026, a0.8.46.
 *
 * Once there is a file the conversation is on the file: these answer with
 * where it is, and every text already sent shows there by its phone number.
 */
interface Who { leadId: number | null; apptId: number | null; roId: number | null; name: string; phone: string | null; maySend: boolean }
type No = { code: number; error: string };

async function who(ctx: Ctx, from: string, id: number): Promise<Who | No> {
  const cid = ctx.company!.id;
  if (from === 'leads') {
    if (!mayReadLeads(ctx.caps)) return { code: 403, error: 'Not permitted' };
    const l = await tqOne<RowDataPacket>(cid, `SELECT l.*, IF(r.voided_at IS NULL, r.id, NULL) AS file FROM leads l LEFT JOIN repair_orders r ON r.id = l.ro_id
      WHERE l.id = ? AND l.deleted_at IS NULL AND l.moved_to_company_id IS NULL`, [id]);
    if (!l) return { code: 404, error: 'No such lead' };
    return { leadId: id, apptId: null, roId: l.file ? Number(l.file) : null, name: [l.first_name, l.last_name].filter(Boolean).join(' '),
      phone: (scrubLead({ ...l } as Record<string, unknown>, ctx.caps, ctx.user.id).phone as string | null) ?? null, maySend: ctx.caps.manageLeads };
  }
  if (!mayBook(ctx.caps)) return { code: 403, error: 'You can see the schedule but not change it.' };
  const a = await tqOne<RowDataPacket>(cid, `SELECT a.lead_id, a.customer_name, COALESCE(NULLIF(a.phone, ''), l.phone) AS phone,
      COALESCE(IF(r.voided_at IS NULL, r.id, NULL), IF(lr.voided_at IS NULL, lr.id, NULL)) AS file
    FROM appointments a LEFT JOIN repair_orders r ON r.id = a.ro_id LEFT JOIN leads l ON l.id = a.lead_id LEFT JOIN repair_orders lr ON lr.id = l.ro_id WHERE a.id = ?`, [id]);
  if (!a) return { code: 404, error: 'That appointment no longer exists.' };
  return { leadId: a.lead_id ? Number(a.lead_id) : null, apptId: id, roId: a.file ? Number(a.file) : null, name: a.customer_name, phone: a.phone ?? null, maySend: true };
}

/** Whether the customer on this file agreed to texts. Ticking it goes to the file's own route, with the file's own permissions. */
async function fileConsent(ctx: Ctx, roId: number) {
  const cid = ctx.company!.id;
  if (!ctx.caps.viewCustomerContact || !await mayTouch(ctx, roId)) return { reason: 'You do not have access to this repair order, so this is not shown.' };
  const phone = (await fileFacts(cid, roId))?.phone ?? null, dest = phone ? normalise('sms', phone) : '';
  const stopped = !!dest && (await suppressionState('sms', dest, cid)).suppressed;
  const c = dest ? await mayContact(cid, 'sms', dest, 'transactional', roId) : null;
  const wording = (await consentText(cid))?.body ?? null, maySend = ctx.caps.editCustomerContact;
  return { phone, on: ctx.features.has('sms') && await smsReady(cid), stopped, allowed: !!c?.allowed, maySend, consentWording: wording,
    reason: c?.allowed ? null : c?.reason ?? null, canConfirm: maySend && dest.length === 10 && !stopped && !c?.allowed && !!wording };
}

export async function registerApptTexts(app: FastifyInstance): Promise<void> {
  for (const from of ['leads', 'schedule']) {
    app.get(`/api/${from}/:id/sms`, async (req, reply) => {
      const ctx = requireCompany(req, reply);
      if (!ctx) return;
      const cid = ctx.company!.id, w = await who(ctx, from, Number((req.params as { id: string }).id));
      if ('error' in w) return reply.code(w.code).send({ error: w.error });
      if (w.roId) return { onFile: w.roId, ...await fileConsent(ctx, w.roId) };
      const dest = w.phone ? normalise('sms', w.phone) : '';
      const messages = dest ? await tq<RowDataPacket[]>(cid, `SELECT id, direction, body, purpose, trigger_key, state, reason, sent_by_name, read_at, created_at
        FROM sms_messages WHERE ro_id IS NULL AND destination = ? AND purpose <> 'staff' ORDER BY created_at, id`, [dest]) : [];
      const unread = messages.filter(m => m.direction === 'in' && !m.read_at).length;
      if (unread) await texec(cid, "UPDATE sms_messages SET read_at = NOW() WHERE ro_id IS NULL AND destination = ? AND direction = 'in' AND read_at IS NULL", [dest]);
      const lead = w.leadId ?? (dest ? (await leadForNumber(cid, dest))?.id ?? null : null);
      if (lead) await texec(cid, "UPDATE notifications SET read_at = NOW() WHERE user_id = ? AND lead_id = ? AND event_key = 'sms.reply' AND read_at IS NULL", [ctx.user.id, lead]);

      const on = ctx.features.has('sms') && await smsReady(cid);
      const stopped = !!dest && (await suppressionState('sms', dest, cid)).suppressed;
      const c = dest ? await mayContact(cid, 'sms', dest, 'transactional', null, await scopeOf(cid, w.leadId, w.apptId)) : null;
      const wording = (await consentText(cid))?.body ?? null;
      return {
        phone: w.phone, messages, unread, on, stopped, allowed: !!c?.allowed, maySend: w.maySend,
        reason: !w.phone ? 'No phone number yet.' : dest.length !== 10 ? 'That is not a ten-digit phone number.' : c?.allowed ? null : c?.reason ?? null,
        canConfirm: w.maySend && dest.length === 10 && !stopped && !c?.allowed && !!wording,
        consentWording: wording, sender: on ? (await smsSummary(cid)).sender : null
      };
    });

    app.post(`/api/${from}/:id/sms`, async (req, reply) => {
      const ctx = requireCompany(req, reply);
      if (!ctx) return;
      const cid = ctx.company!.id, w = await who(ctx, from, Number((req.params as { id: string }).id));
      if ('error' in w) return reply.code(w.code).send({ error: w.error });
      if (!w.maySend) return reply.code(403).send({ error: 'Not permitted' });
      if (w.roId) return reply.code(409).send({ error: 'This car has a file now. Text them from the file.', onFile: w.roId });
      const body = String((req.body as { body?: string })?.body ?? '').trim();
      if (!body) return reply.code(400).send({ error: 'Write a message first.' });
      if (body.length > 600) return reply.code(400).send({ error: 'That is too long for a text.' });
      if (!w.phone) return reply.code(400).send({ error: 'No phone number yet.' });
      const r = await sendSms(cid, w.phone, body, { purpose: 'transactional', scope: await scopeOf(cid, w.leadId, w.apptId), sentBy: ctx.user.id, sentByName: ctx.user.name });
      if (!r.ok) return reply.code(400).send({ error: r.reason ?? 'Not sent.' });
      return r;
    });

    /** The shop stating the customer agreed to texts, as on the file. */
    app.post(`/api/${from}/:id/sms/consent`, async (req, reply) => {
      const ctx = requireCompany(req, reply);
      if (!ctx) return;
      const cid = ctx.company!.id, w = await who(ctx, from, Number((req.params as { id: string }).id));
      if ('error' in w) return reply.code(w.code).send({ error: w.error });
      if (!w.maySend) return reply.code(403).send({ error: 'Not permitted' });
      if (w.roId) return reply.code(409).send({ error: 'This car has a file now. Turn texts on there.', onFile: w.roId });
      const no = await recordAgreed(cid, w.phone, { leadId: w.leadId, apptId: w.apptId }, ctx.user, req.ip, from === 'leads' ? 'lead' : 'schedule');
      if (no) return reply.code(400).send({ error: no });
      void consentGiven(cid, { leadId: w.leadId, apptId: w.apptId }).catch(e => req.log.error(e));
      await audit(cid, actorFrom(req), { entity: 'consents', entityId: w.leadId ?? w.apptId, action: 'consent_confirmed', area: 'Messages',
        label: `Text updates confirmed by the shop for ${w.name || 'a lead'}. The customer agreed`, detail: { channel: 'sms', captured_by: from } });
      return { ok: true };
    });
  }

  /** Everything flagged: it is 8 hours away and not confirmed, or they want another time. */
  app.get('/api/appointments/unconfirmed', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!ctx.features.has('sched') || !mayBook(ctx.caps)) return { items: [] };
    return { items: (await confirmations(ctx.company!.id, ctx.company!.timezone)).filter(i => i.flagged) };
  });

  /** Somebody called them, or is taking it back. */
  app.post('/api/schedule/:id/confirm', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!mayBook(ctx.caps)) return reply.code(403).send({ error: 'You can see the schedule but not change it.' });
    const s = (req.body as { state?: string | null })?.state ?? null;
    if (s !== null && s !== 'confirmed' && s !== 'reschedule') return reply.code(400).send({ error: 'Pick confirmed or wants another time.' });
    const id = Number((req.params as { id: string }).id);
    const r = await setAnswer(ctx.company!.id, id, s, `Marked by ${ctx.user.name}`, ctx.user);
    if (!r) return reply.code(404).send({ error: 'That appointment no longer exists.' });
    if (s === null) tellSoon(ctx.company!.id, id);
    return { ok: true };
  });

  /* ------------------------------------------------- the link in the email */

  /* same-origin, not no-referrer as on /w/: with no-referrer the browser sends no origin and the form is refused.
     Opening it changes nothing, because mail scanners open links. Held to WCAG 2.1 AA, as every page a customer sees. */
  const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
  const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><style>body{margin:0;background:#fff;color:#1b1f27;font:400 17px/1.5 system-ui,-apple-system,sans-serif}main{max-width:480px;margin:0 auto;padding:32px 20px}
h1{font-size:23px;line-height:1.3;margin:0 0 10px}p{margin:0 0 14px;color:#4b5363}button{display:block;width:100%;font:600 17px/1.4 inherit;font-family:inherit;border-radius:12px;padding:15px;margin:0 0 12px;cursor:pointer;background:#1f4fbf;color:#fff;border:1px solid #1f4fbf}
button.o{background:#fff;color:#1f4fbf}form{margin:22px 0}a{color:#1f4fbf}a:focus-visible,button:focus-visible{outline:3px solid #1f4fbf;outline-offset:3px}</style></head><body><main>${body}</main></body></html>`;
  type Link = NonNullable<Awaited<ReturnType<typeof readAnswerLink>>>;
  const call = (l: Link) => l.shop.shopPhone ? `<p>Questions? Call <a href="tel:${esc(l.shop.shopPhone.replace(/[^\d+]/g, ''))}">${esc(l.shop.shopPhone)}</a>.</p>` : '';
  const gone = () => page('This appointment has changed', '<h1>This appointment has changed</h1><p>It was moved or cancelled after this email was sent. Call the shop for the current time.</p>');
  const shown = (l: Link) => {
    const head = `<p>${esc(l.shop.shopName)}<br>${esc(l.day)} at ${esc(l.time)}</p>`, s = l.a.confirm_state;
    if (l.past) return page('This appointment has passed', `<h1>This appointment has passed</h1>${head}${call(l)}`);
    const title = s === 'confirmed' ? 'Your appointment is confirmed' : s === 'reschedule' ? 'The shop will call you to set another time' : `Confirm your ${l.what}`;
    return page(title, `<h1>${esc(title)}</h1>${head}<form method="post">
      ${s === 'confirmed' ? '' : '<button name="answer" value="confirmed">Confirm</button>'}${s === 'reschedule' ? '' : '<button class="o" name="answer" value="reschedule">I need another time</button>'}</form>${call(l)}`);
  };

  await app.register(async (pub) => {
    pub.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(String(body)))));
    pub.get('/a/:code', async (req, reply) => {
      reply.type('text/html').header('cache-control', 'no-store').header('referrer-policy', 'same-origin');
      const l = await readAnswerLink((req.params as { code: string }).code);
      return l ? shown(l) : reply.code(404).send(gone());
    });
    pub.post('/a/:code', async (req, reply) => {
      reply.type('text/html').header('cache-control', 'no-store').header('referrer-policy', 'same-origin');
      const code = (req.params as { code: string }).code, l = await readAnswerLink(code);
      if (!l) return reply.code(404).send(gone());
      const answer = String((req.body as { answer?: string } | null)?.answer ?? '');
      if (!l.past && (answer === 'confirmed' || answer === 'reschedule')) await setAnswer(l.cid, Number(l.a.id), answer, 'By email');
      return reply.code(303).header('location', `/a/${code}`).send('');
    });
  });
}

/** The shop saying the customer agreed. Returns what is wrong, or null. The wording is read here, never from the screen. */
export async function recordAgreed(cid: number, phone: string | null | undefined, on: { leadId?: number | null; roId?: number | null; apptId?: number | null },
  user: { name: string }, ip: string, where: string): Promise<string | null> {
  const no = await agreedProblem(cid, phone);
  if (no) return no;
  await recordConsent(cid, { kind: 'transactional', channel: 'sms', destination: phone!, granted: true, source: 'desk', wordingShown: (await consentText(cid))!.body,
    boxesTicked: `confirmed by shop — ${user.name}, ${where}`, ip, leadId: on.leadId, roId: on.roId, appointmentId: on.apptId });
  return null;
}

export async function agreedProblem(cid: number, phone: string | null | undefined): Promise<string | null> {
  if (normalise('sms', phone ?? '').length !== 10) return 'Texts need a ten-digit phone number.';
  if (!(await consentText(cid))?.body) return 'Texts cannot be turned on until the shop saves its consent wording in Admin, under Web form.';
  return null;
}
