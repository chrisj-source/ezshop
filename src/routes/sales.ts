import { FastifyInstance } from 'fastify';
import { RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { tq, texec, tqOne, withTenantTx } from '../db/tenant';
import { requireCompany, requireFeature } from '../middleware/context';
import { extAllowed, extOfKey, extensionOf, removeFile, serveAs, storageKey, writeBuffer, writeStream } from '../lib/storage';
import { EDGES, heicToJpeg, imageSize, resizeToKey } from '../lib/media';
import { leadPhotosToFile } from '../lib/leaddocs';
import { formProblem, isSigned, readDraft, savedForm } from '../lib/workorder';
import { batchNote, keepBatchNote, onceOnly, uploadId } from '../lib/uploads';
import { mayReadLeads } from '../permissions';
import { notify } from '../notify';
import { consentReady, consentText, normalise, recordConsent } from '../lib/consent';
import { isSuppressed } from '../lib/suppression';
import { atShopWallClock, closedReason, dayWindow, shopCalendar } from '../lib/shophours';
import { pushAppointment } from './gcal';
import { audit } from '../lib/audit';
import { actorFrom } from './audit';

/**
 * The mobile sales app.
 *
 * A rep on the road writes an opportunity: name, phone, a photo of the signed
 * contract. That raises a lead. Then the shop's remaining drop capacity decides
 * what they can promise the customer — or tells them to bring the car in
 * themselves.
 */
export async function registerSales(app: FastifyInstance): Promise<void> {

  /** What a rep needs to know before they promise anything. */
  app.get('/api/sales/capacity', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!requireFeature(ctx, 'msales', reply)) return;

    const days = Math.min(Math.max(Number((req.query as { days?: string }).days ?? 10), 1), 30);
    const cid = ctx.company!.id;

    const capRow = await tqOne<RowDataPacket & { setting_value: string }>(cid,
      "SELECT setting_value FROM shop_settings WHERE setting_key = 'cap_drop'");
    const cap = Number(capRow?.setting_value ?? 0);

    const closedRow = await tqOne<RowDataPacket & { setting_value: string }>(cid,
      "SELECT setting_value FROM shop_settings WHERE setting_key = 'closed_days'");
    const closed = String(closedRow?.setting_value ?? '')
      .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

    const booked = await tq<RowDataPacket[]>(cid, `
      SELECT DATE_FORMAT(starts_at, '%Y-%m-%d') AS day, COUNT(*) AS n
      FROM appointments
      WHERE cancelled_at IS NULL AND kind = 'drop'
        AND starts_at >= CURDATE() AND starts_at < DATE_ADD(CURDATE(), INTERVAL ? DAY)
      GROUP BY day`, [days]);

    const used: Record<string, number> = {};
    for (const b of booked) used[String(b.day)] = Number(b.n);

    const cal = await shopCalendar(cid, ctx.company!.timezone);

    const names = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const out = [];

    for (let i = 0; i < days; i++) {
      const d = new Date();
      d.setHours(12, 0, 0, 0);
      d.setDate(d.getDate() + i);
      const iso = isoDay(d);
      const weekday = names[d.getDay()];
      const win = dayWindow(cal, iso, d.getDay());
      const isClosed = closed.includes(weekday) || win.closed;
      const u = used[iso] ?? 0;
      out.push({
        day: iso,
        weekday,
        label: d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }),
        used: u,
        cap,
        open: isClosed ? 0 : Math.max(0, cap - u),
        closed: isClosed,
        /* The times a drop can be promised at. */
        from: win.open.slice(0, 5),
        to: win.close.slice(0, 5)
      });
    }

    /* The shop's write-up rules ride along here rather than costing a second
       request on a phone in a parking lot. The screen mirrors them; the POST
       enforces them. */
    const ruleRows = await tq<Array<RowDataPacket & { setting_key: string; setting_value: string }>>(
      cid, `SELECT setting_key, setting_value FROM shop_settings
             WHERE setting_key IN ('sales_require_address', 'sales_require_drop',
                                   'sales_onboard_red_hours')`
    ).catch(() => []);
    const rl: Record<string, string> = {};
    for (const x of ruleRows) rl[x.setting_key] = x.setting_value;

    /* The text updates toggle. Offered once the shop has saved its own consent
       wording; before that there is nothing to record it against. */
    const ready = await consentReady(cid);
    const texts = {
      ready,
      wording: ready ? (await consentText(cid))?.body ?? null : null,
      smsOn: ctx.features.has('sms')
    };

    return {
      capacity: cap,
      /* Write one is the work order itself, once the shop has set one up. */
      workOrder: ctx.caps.signWorkOrders && ctx.caps.manageLeads && !formProblem(await savedForm(cid)),
      texts,
      days: out,
      // If nothing is open in the window, the rep drives it in themselves —
      // better than promising a slot the shop cannot take.
      anyOpen: out.some(d => d.open > 0),
      rules: {
        address: rl.sales_require_address !== '0',
        drop: rl.sales_require_drop !== '0',
        onboardRedHours: Math.max(1, Number(rl.sales_onboard_red_hours ?? 12) || 12)
      }
    };
  });

  /**
   * Write an opportunity. Multipart so the contract photo comes with it.
   * Creates a lead, files the photo, and optionally books the drop.
   */
  app.post('/api/sales/opportunity', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!requireFeature(ctx, 'msales', reply)) return;
    if (!ctx.caps.manageLeads) return reply.code(403).send({ error: 'Not permitted' });
    if (!req.isMultipart()) return reply.code(400).send({ error: 'Expected a multipart submission' });

    const cid = ctx.company!.id;
    const fields: Record<string, string> = {};
    const shots: Array<{ key: string; bytes: number; mime: string; name: string; thumb?: string; dim?: string }> = [];
    const thumbs = new Map<string, string>();
    const dims = new Map<string, string>();

    for await (const part of req.parts()) {
      if (part.type === 'field') {
        if (part.fieldname.startsWith('dim')) dims.set(part.fieldname.slice(3), String(part.value));
        else fields[part.fieldname] = String(part.value);
        continue;
      }

      const ext = extensionOf(part.filename ?? '', part.mimetype);
      if (!extAllowed(ext)) {
        part.file.resume();
        return reply.code(415).send({
          error: `Cannot accept a .${ext} file. Photos (JPEG, PNG, HEIC, GIF) and PDFs only.`
        });
      }
      const key = storageKey(cid, ext);
      const bytes = await writeStream(key, part.file, req.raw);

      if (part.fieldname.startsWith('thumb')) {
        thumbs.set(part.fieldname.slice(5), key);
      } else {
        shots.push({
          key, bytes,
          mime: part.mimetype ?? 'image/jpeg',
          name: part.filename ?? 'contract.jpg',
          thumb: part.fieldname.replace(/^(file|photo|contract)/, '')
        });
      }
    }

    const first = (fields.firstName ?? '').trim();
    const last = (fields.lastName ?? '').trim();
    const phone = (fields.phone ?? '').trim();
    const address = (fields.address ?? '').trim();
    const city = (fields.city ?? '').trim();
    const addrState = (fields.addrState ?? '').trim();
    const zip = (fields.zip ?? '').trim();

    if (!last && !first) return reply.code(400).send({ error: 'A name is required.' });
    if (!phone) return reply.code(400).send({ error: 'A phone number is required.' });

    const dropDay = (fields.dropDay ?? '').trim();
    const selfDeliver = fields.selfDeliver === '1';
    /* A phone still on the old screen sends no time, and gets the 9:00 it always did. */
    const dropTime = (fields.dropTime ?? '').trim() || '09:00';
    if (dropDay && !selfDeliver) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dropDay) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(dropTime)) {
        return reply.code(400).send({ error: 'Pick a day and a time for the drop-off.', field: 'dropTime' });
      }
      if (fields.dropTime) {
        const at = atShopWallClock(`${dropDay} ${dropTime}:00`, ctx.company!.timezone);
        const shut = at ? closedReason(await shopCalendar(cid, ctx.company!.timezone), at) : null;
        if (shut) return reply.code(409).send({ error: `Pick another time — ${shut}.`, field: 'dropTime' });
      }
    }

    /**
     * The sales screen asks for more than the counter does, and the shop
     * decides how much.
     *
     * Both of these are settings rather than constants: a shop that sells
     * differently turns them off without a deploy. They are enforced here and
     * not only in the browser — the screen is a phone in a parking lot and the
     * request is the thing that has to be right.
     *
     * Deliberately NOT applied at check-in or on the board: a car at the door
     * must never be blocked because nobody asked for a zip code, and a
     * wholesale vehicle may have no retail customer at all.
     */
    const rules = await tq<Array<RowDataPacket & { setting_key: string; setting_value: string }>>(
      cid, `SELECT setting_key, setting_value FROM shop_settings
             WHERE setting_key IN ('sales_require_address', 'sales_require_drop')`
    ).catch(() => []);
    const rule: Record<string, string> = {};
    for (const x of rules) rule[x.setting_key] = x.setting_value;

    if (rule.sales_require_address !== '0' && (!address || !city || !zip)) {
      return reply.code(400).send({
        error: 'The address, city and ZIP are needed on a sales write-up. ' +
               'The shop can switch that off under Settings.',
        field: !address ? 'address' : !city ? 'city' : 'zip'
      });
    }

    /* A drop, or an explicit "they are bringing it themselves". Silence is the
       thing being refused — "I'll bring it sometime" is how a sold job becomes
       a lost one. */
    if (rule.sales_require_drop !== '0' && !dropDay && !selfDeliver) {
      return reply.code(400).send({
        error: 'Book a drop-off day, or mark that the customer is delivering it ' +
               'themselves. The shop can switch that off under Settings.',
        field: 'dropDay'
      });
    }

    /**
     * Text message updates: the rep stating that the customer agreed. Off
     * writes nothing, because off only means nobody confirmed it.
     *
     * The wording is read here and never from the phone. A number that replied
     * STOP is carried without consent; only the customer can undo that.
     */
    const wantsTexts = fields.textUpdates === '1';
    let wording: string | null = null;
    let stopped = false;
    if (wantsTexts) {
      if (normalise('sms', phone).length !== 10) {
        return reply.code(400).send({ error: 'Text updates need a ten-digit phone number.', field: 'phone' });
      }
      wording = await consentReady(cid) ? (await consentText(cid))?.body ?? null : null;
      if (!wording) {
        return reply.code(400).send({
          error: 'Text updates cannot be turned on until the shop saves its consent wording in Admin, under Web form.',
          field: 'textUpdates'
        });
      }
      stopped = await isSuppressed('sms', phone, cid);
    }

    /* From the work order: what was filled in, and a key so one sent twice makes one lead. */
    const writeKey = /^[A-Za-z0-9-]{16,40}$/.test(fields.key ?? '') ? fields.key : null;
    let draft: Record<string, string> | null = null;
    if (fields.draft && fields.draft.length < 40000) {
      try { draft = readDraft(JSON.parse(fields.draft)); } catch { return reply.code(400).send({ error: 'Reload the page and try again.' }); }
    }
    const before = async () => {
      const w = writeKey ? await tqOne<RowDataPacket>(cid,
        'SELECT l.id, l.lead_number, l.appointment_id FROM work_order_drafts d JOIN leads l ON l.id = d.lead_id WHERE d.write_key = ? AND l.owner_user_id = ?', [writeKey, ctx.user.id]) : null;
      return w ? { ok: true, leadId: Number(w.id), leadNumber: w.lead_number, appointmentId: w.appointment_id, textUpdates: !wantsTexts ? 'off' : stopped ? 'stopped' : 'on', photos: 0, again: true } : null;
    };
    const already = await before();
    if (already) return already;

    const made = await withTenantTx(cid, async (c) => {
      const [seq] = await c.query<RowDataPacket[]>(
        `SELECT COALESCE(MAX(CAST(SUBSTRING(lead_number, 2) AS UNSIGNED)), 0) + 1 AS n FROM leads`);
      const num = 'L' + String(Number(seq[0].n ?? 1)).padStart(5, '0');

      const [l] = await c.query<ResultSetHeader>(`
        INSERT INTO leads
          (lead_number, source, state, first_name, last_name, phone, email,
           address, city, addr_state, zip,
           vehicle_text, damage_note, owner_user_id, first_reply_at)
        VALUES (?, 'sales app', 'contacted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
        [num, first || null, last || null, phone, (fields.email ?? '').trim() || null,
         address || null, city || null, addrState || null, zip || null,
         (fields.vehicleText ?? '').trim() || null, (fields.note ?? '').trim() || null,
         ctx.user.id]);

      const leadId = l.insertId;
      if (writeKey || draft) {
        await c.query('INSERT INTO work_order_drafts (lead_id, data, write_key, user_name) VALUES (?, ?, ?, ?)',
          [leadId, draft && JSON.stringify(draft), writeKey, ctx.user.name]);
      }
      if (draft?.pay === 'insurance') await c.query("UPDATE leads SET payer = 'insurance' WHERE id = ?", [leadId]);

      await c.query(
        `INSERT INTO lead_events (lead_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
        [leadId, `Written on the road by ${ctx.user.name}${shots.length || Number(fields.photoCount) > 0 ? ' with a contract photo' : ''}.`,
         ctx.user.id, ctx.user.name]);

      let appointmentId: number | null = null;

      if (dropDay && !selfDeliver) {
        const [cnt] = await c.query<RowDataPacket[]>(`
          SELECT COUNT(*) AS n FROM appointments
          WHERE cancelled_at IS NULL AND kind = 'drop' AND DATE(starts_at) = ?`, [dropDay]);
        const [capRow] = await c.query<RowDataPacket[]>(
          "SELECT setting_value FROM shop_settings WHERE setting_key = 'cap_drop'");
        const cap = Number(capRow[0]?.setting_value ?? 0);

        if (cap > 0 && Number(cnt[0].n ?? 0) >= cap) {
          throw new Error(`${dropDay} filled up while you were writing this. Pick another day.`);
        }

        const [a] = await c.query<ResultSetHeader>(`
          INSERT INTO appointments
            (kind, starts_at, duration_min, lead_id, customer_name, vehicle_text, phone, note, created_by)
          VALUES ('drop', ?, 30, ?, ?, ?, ?, ?, ?)`,
          [`${dropDay} ${dropTime}:00`, leadId, [first, last].filter(Boolean).join(' '),
           (fields.vehicleText ?? '').trim() || null, phone,
           'Booked from the sales app', ctx.user.id]);

        appointmentId = a.insertId;
        await c.query('UPDATE leads SET appointment_id = ?, state = ? WHERE id = ?',
          [appointmentId, 'appraisal_booked', leadId]);
        await c.query(
          `INSERT INTO lead_events (lead_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
          [leadId, `Drop off booked for ${dropDay} at ${dropTime}.`, ctx.user.id, ctx.user.name]);
      }

      if (selfDeliver) {
        await c.query(
          `INSERT INTO lead_events (lead_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
          [leadId, `${ctx.user.name} is bringing the vehicle in themselves — no drop slot used.`,
           ctx.user.id, ctx.user.name]);
      }

      if (wantsTexts) {
        if (!stopped) {
          await recordConsent(cid, {
            kind: 'transactional', channel: 'sms', destination: phone, granted: true,
            source: 'sales_app', wordingShown: wording,
            boxesTicked: `confirmed by shop — ${ctx.user.name}, sales app`,
            ip: req.ip, userAgent: String(req.headers['user-agent'] ?? ''), leadId, appointmentId
          }, c);
        }
        await c.query(
          `INSERT INTO lead_events (lead_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
          [leadId, stopped
            ? 'Text updates were not turned on: this number replied STOP.'
            : `Text updates on. ${ctx.user.name} confirmed the customer agreed.`,
           ctx.user.id, ctx.user.name]);
      }

      return { leadId, leadNumber: num, appointmentId,
        textUpdates: wantsTexts ? (stopped ? 'stopped' : 'on') : 'off' };
    }).catch(async (e: { code?: string }) => {
      /* The same write-up, sent twice at once. */
      const was = e.code === 'ER_DUP_ENTRY' ? await before() : null;
      if (was) return was;
      throw e;
    });
    if ('again' in made) return made;
    const result = made;

    if (result.appointmentId) pushAppointment(cid, result.appointmentId, 'save').catch(() => {});

    if (result.textUpdates === 'on') {
      await audit(cid, actorFrom(req), {
        entity: 'consents', entityId: result.leadId, action: 'consent_confirmed', area: 'Messages',
        label: `Text updates confirmed by the shop on lead ${result.leadNumber} — the customer agreed`,
        detail: { channel: 'sms', captured_by: 'sales app' } });
    }

    // The contract photo is filed against the lead, not a repair order — there
    // is no RO yet. It moves across on conversion.
    for (const s of shots) {
      const idx = s.thumb ?? '';
      const [w, h] = (dims.get(idx) ?? '').split('x').map(Number);
      await texec(cid, `
        INSERT INTO lead_documents
          (lead_id, label, storage_key, thumb_key, mime_type, width, height, size_bytes, uploaded_by, uploaded_name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [result.leadId, s.name.slice(0, 190), s.key, thumbs.get(idx) ?? null,
         s.mime, w || null, h || null, s.bytes, ctx.user.id, ctx.user.name]);
    }

    await notify({
      companyId: cid,
      event: 'assign.file',
      leadId: result.leadId,
      title: `New opportunity — ${[first, last].filter(Boolean).join(' ')}`,
      body: `${ctx.user.name} wrote ${result.leadNumber}` +
        (result.appointmentId ? `, dropping ${dropDay}.` : selfDeliver ? ', bringing it in themselves.' : '.'),
      actorUserId: ctx.user.id,
      dedupeKey: `opp:${result.leadId}`
    }).catch(() => {});

    return { ok: true, ...result, photos: shots.length };
  });

  /** A rep's own recent work, so they can see what they wrote. */
  app.get('/api/sales/mine', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;

    const rows = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT l.id, l.lead_number, l.first_name, l.last_name, l.phone, l.vehicle_text,
             l.state, l.received_at, l.ro_id, r.ro_number,
             a.starts_at AS drop_at,
             (SELECT COUNT(*) FROM lead_documents d WHERE d.lead_id = l.id AND d.deleted_at IS NULL
                 AND NOT EXISTS (SELECT 1 FROM work_orders w WHERE w.lead_document_id = d.id)) AS photos,
             (SELECT COUNT(*) FROM work_orders w WHERE w.lead_id = l.id) AS signed,
             (SELECT COUNT(*) FROM work_order_drafts d WHERE d.lead_id = l.id AND d.data IS NOT NULL) AS drafted
      FROM leads l
      LEFT JOIN repair_orders r ON r.id = l.ro_id
      LEFT JOIN appointments a ON a.id = l.appointment_id
      WHERE l.deleted_at IS NULL AND l.owner_user_id = ?
        AND l.received_at > DATE_SUB(NOW(), INTERVAL 60 DAY)
      ORDER BY l.received_at DESC LIMIT 100`, [ctx.user.id]);

    const [sum] = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT COUNT(*) AS written,
             SUM(state = 'won') AS won,
             SUM(state = 'lost') AS lost
      FROM leads
      WHERE deleted_at IS NULL AND owner_user_id = ?
        AND received_at > DATE_SUB(NOW(), INTERVAL 30 DAY)`, [ctx.user.id]);

    return {
      opportunities: rows,
      summary: {
        written: Number(sum.written ?? 0),
        won: Number(sum.won ?? 0),
        lost: Number(sum.lost ?? 0)
      }
    };
  });

  /**
   * Add work order photos to a lead. From the new lead screen, straight after
   * the lead is made, or later from the lead itself.
   */
  app.post('/api/leads/:id/documents', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    /* The sales app sends its contract photos here, right after the write-up. */
    if (!ctx.features.has('msales') && !requireFeature(ctx, 'leads', reply)) return;
    if (!ctx.caps.manageLeads) return reply.code(403).send({ error: 'Not permitted' });
    if (!req.isMultipart()) return reply.code(400).send({ error: 'Expected a file upload' });
    const cid = ctx.company!.id;
    const id = Number((req.params as { id: string }).id);
    const q = req.query as { up?: string; batch?: string };
    const mine = `lead:${cid}:${id}:${ctx.user.id}:`;
    const up = uploadId(q.up), batch = uploadId(q.batch);

    return onceOnly(up && mine + up, () => fileThem(), () => { req.raw.resume(); });

    async function fileThem() {
    if (!ctx) return;
    const lead = await tqOne<RowDataPacket>(cid, 'SELECT ro_id, deleted_at FROM leads WHERE id = ?', [id]);
    if (!lead) return reply.code(404).send({ error: 'No such lead' });
    if (lead.deleted_at) return reply.code(400).send({ error: 'That lead is deleted. Restore it first.' });

    const main = new Map<string, { key: string; bytes: number; mime: string; name: string }>();
    const thumbs = new Map<string, string>();
    const dims = new Map<string, string>();
    const drop = async () => { for (const k of [...[...main.values()].map(m => m.key), ...thumbs.values()]) await removeFile(k); };

    for await (const part of req.parts()) {
      if (part.type === 'field') {
        if (part.fieldname.startsWith('dim')) dims.set(part.fieldname.slice(3), String(part.value));
        continue;
      }
      const ext = extensionOf(part.filename ?? '', part.mimetype);
      if (!extAllowed(ext)) {
        part.file.resume();
        await drop();
        return reply.code(415).send({ error: `Cannot accept a .${ext} file. Photos (JPEG, PNG, HEIC, GIF) and PDFs only.` });
      }
      const key = storageKey(cid, ext);
      const bytes = await writeStream(key, part.file, req.raw);
      if ((part.file as unknown as { truncated?: boolean }).truncated) {
        await removeFile(key);
        await drop();
        return reply.code(413).send({ error: 'That file is too large. 25 MB maximum.' });
      }
      const i = part.fieldname.replace(/^(file|thumb)/, '');
      if (part.fieldname.startsWith('thumb')) thumbs.set(i, key);
      else main.set(i, { key, bytes, mime: part.mimetype ?? '', name: part.filename || 'work order' });
    }
    if (!main.size) { await drop(); return reply.code(400).send({ error: 'No file received' }); }

    for (const [i, m] of main) {
      let [w, h] = (dims.get(i) ?? '').split('x').map(Number);
      let thumb = thumbs.get(i) ?? null;
      /* The browser makes the small version of anything it can read. What it
         could not (an iPhone HEIC on a PC) is turned into a JPEG here. */
      if (/^hei[cf]$/.test(extOfKey(m.key))) {
        const jpg = await heicToJpeg(m.key).catch(() => null);
        if (jpg) {
          const k = storageKey(cid, 'jpg');
          m.bytes = await writeBuffer(k, jpg);
          await removeFile(m.key);
          m.key = k; m.mime = 'image/jpeg'; m.name = m.name.replace(/\.[^.]+$/, '') + '.jpg';
          const t = await resizeToKey(k, storageKey(cid, 'jpg'), EDGES.thumb, 72).catch(() => null);
          if (t) thumb = t.key;
          const size = await imageSize(k);
          if (size) { w = size.width; h = size.height; }
        }
      }
      await texec(cid, `
        INSERT INTO lead_documents
          (lead_id, label, storage_key, thumb_key, mime_type, width, height, size_bytes, uploaded_by, uploaded_name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, m.name.slice(0, 190), m.key, thumb, m.mime.slice(0, 96), w || null, h || null, m.bytes, ctx.user.id, ctx.user.name]);
    }
    /* Photos picked together are one line in the history, however many requests. */
    const key = batch && mine + batch;
    const had = batchNote(key);
    const n = main.size + (had?.count ?? 0);
    const line = `${n} work order photo${n === 1 ? '' : 's'} added.`;
    if (had) {
      await texec(cid, 'UPDATE lead_events SET body = ? WHERE id = ?', [line, had.noteId]);
      keepBatchNote(key, had.noteId, n);
    } else {
      const ev = await texec(cid, `INSERT INTO lead_events (lead_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
        [id, line, ctx.user.id, ctx.user.name]);
      keepBatchNote(key, ev.insertId, n);
    }
    if (lead.ro_id) await leadPhotosToFile(cid, id, Number(lead.ro_id), ctx.user);
    return { ok: true, photos: main.size };
    }
  });

  /** Off the lead. A copy already on the repair order stays there. */
  app.delete('/api/lead-documents/:id', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const cid = ctx.company!.id;
    const id = Number((req.params as { id: string }).id);
    if (!ctx.caps.manageLeads) return reply.code(403).send({ error: 'Not permitted' });
    const d = await tqOne<RowDataPacket>(cid, `
      SELECT d.lead_id, d.label, d.storage_key, d.thumb_key, d.uploaded_by, l.lead_number, l.moved_to_company_id
        FROM lead_documents d JOIN leads l ON l.id = d.lead_id WHERE d.id = ? AND d.deleted_at IS NULL`, [id]);
    if (!d) return reply.code(404).send({ error: 'No such photo' });
    if (d.moved_to_company_id) return reply.code(409).send({ error: 'This lead was moved to another location. Work on it there.' });
    if (await isSigned(cid, 'lead_document_id', id)) return reply.code(409).send({ error: 'This is a signed work order. It cannot be deleted.' });
    if (Number(d.uploaded_by) !== ctx.user.id && !ctx.caps.deleteDocuments) {
      return reply.code(403).send({ error: 'Only the person who added it, or somebody who can delete documents, can remove it.' });
    }
    await texec(cid, 'UPDATE lead_documents SET deleted_at = NOW() WHERE id = ?', [id]);
    await removeFile(String(d.storage_key));
    if (d.thumb_key) await removeFile(String(d.thumb_key));
    await texec(cid, `INSERT INTO lead_events (lead_id, kind, body, user_id, user_name) VALUES (?, 'auto', ?, ?, ?)`,
      [d.lead_id, 'Work order photo removed.', ctx.user.id, ctx.user.name]);
    await audit(cid, actorFrom(req), {
      entity: 'lead', entityId: Number(d.lead_id), action: 'lead_photo_deleted', area: 'Lead',
      label: `Removed work order photo from lead ${d.lead_number}`,
      changes: [{ field: 'Photo', from: String(d.label), to: null }]
    });
    return { ok: true };
  });

  /** Photos filed against a lead. */
  app.get('/api/leads/:id/documents', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!mayReadLeads(ctx.caps)) return reply.code(403).send({ error: 'Not permitted' });
    const id = Number((req.params as { id: string }).id);

    const rows = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT id, label, width, height, size_bytes, thumb_key IS NOT NULL AS has_thumb,
             storage_key, uploaded_by, uploaded_name, created_at
      FROM lead_documents d WHERE lead_id = ? AND deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM work_orders w WHERE w.lead_document_id = d.id) ORDER BY id`, [id]);

    return { documents: rows.map(({ storage_key, uploaded_by, ...d }) => ({
      ...d, kind: extOfKey(String(storage_key)),
      canRemove: ctx.caps.manageLeads && (Number(uploaded_by) === ctx.user.id || ctx.caps.deleteDocuments)
    })) };
  });

  app.get('/api/lead-documents/:id', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!mayReadLeads(ctx.caps)) return reply.code(403).send({ error: 'Not permitted' });
    const id = Number((req.params as { id: string }).id);
    const q = req.query as { variant?: string; download?: string };

    const doc = await tqOne<RowDataPacket & {
      storage_key: string; thumb_key: string | null; mime_type: string | null; label: string;
    }>(ctx.company!.id,
      'SELECT storage_key, thumb_key, mime_type, label FROM lead_documents WHERE id = ? AND deleted_at IS NULL',
      [id]);
    if (!doc) return reply.code(404).send({ error: 'No such document' });

    const { readStream } = await import('../lib/storage');
    const wantThumb = q.variant === 'thumb' && doc.thumb_key;

    /* Off the extension this server assigned, never mime_type: that is whatever
       the phone claimed, and a page served as a page runs as the person who
       opens it. Same rule as routes/documents.ts. */
    const served = wantThumb
      ? { type: 'image/jpeg', disposition: 'inline' }
      : serveAs(extOfKey(doc.storage_key), q.download === '1');
    reply.header('content-type', served.type);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('content-disposition',
      `${served.disposition}; filename="${doc.label.replace(/[^\w .-]/g, '_')}"`);
    reply.header('cache-control', 'private, max-age=31536000, immutable');
    return reply.send(readStream(wantThumb ? doc.thumb_key! : doc.storage_key));
  });
}

function isoDay(d: Date | string): string {
  const date = typeof d === 'string' ? new Date(d) : d;
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
