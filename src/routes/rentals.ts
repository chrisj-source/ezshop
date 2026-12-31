import { FastifyInstance, FastifyReply } from 'fastify';
import { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { tq, tqOne, texec, withTenantTx } from '../db/tenant';
import { Ctx, requireCompany } from '../middleware/context';
import { mayTouch } from './ro';
import { actorFrom } from './audit';
import { audit } from '../lib/audit';
import { signatureJpeg } from '../lib/signature';
import { fileExists, removeFile, storageKey, writeBuffer } from '../lib/storage';
import { sendSms } from '../lib/sms';
import { letter } from '../lib/mail';
import { unsubscribeUrl } from '../lib/suppression';
import { customerLink, LINK_DAYS, logSend, phoneText, readLink, vinOk } from '../lib/workorder';
import {
  CARDS, checkIn, FUEL, holding, noteRental, readRental, realDay, Rental, RENTAL_KEY, rentalPdf, rentalProblem, savedRental, shownRental
} from '../lib/rental';
import { adminLocations, esc, logoPicture, mailSigned, page, putSetting, sendSigned, smsOn, Subject, subject, ymdIn } from './workorder';

/**
 * The Rental tab (web/rental.html), signing an agreement (web/rental-sign.html),
 * the car list, the shop's wording (Admin) and the customer's own link.
 * Built 31 Dec 2026, a0.8.55.
 */

type Row = RowDataPacket & { id: number; car_id: number; lead_id: number | null; ro_id: number | null; data: string; signer_name: string; signed_at: Date;
  storage_key: string; copy_text: number };

const what = 'rental agreement';
const todayOf = (ctx: Ctx) => ymdIn(ctx.company!.timezone || 'America/Chicago');

async function toCustomer(cid: number, w: Row, how: 'text' | 'email', asked: boolean, user: { id: number; name: string }) {
  const d = JSON.parse(w.data) as Rental, form = await shownRental(cid), url = customerLink(cid, w.id, 'rental');
  let out: { ok: boolean; reason: string | null };
  if (how === 'text') {
    const s = await sendSms(cid, d.phone, `${form.name}: here is your signed copy of the rental agreement. ${url} The link works for ${LINK_DAYS} days.`,
      { purpose: asked ? 'requested' : 'transactional', roId: w.ro_id, sentBy: user.id, sentByName: user.name, triggerKey: 'rental' });
    out = { ok: s.ok, reason: s.reason };
  } else {
    if (!d.email) return { ok: false, reason: 'There is no email address on it.' };
    const l = letter('Your signed rental agreement', [
      'Here is your signed copy of the rental agreement. It is attached to this email.',
      `You can also open it with the button below for ${LINK_DAYS} days.`,
      `Questions? Call ${form.name} at ${form.phone}.`
    ], { label: 'Open the signed copy', url }, unsubscribeUrl(cid, 'email', d.email));
    out = await mailSigned(cid, w.storage_key, 'Signed rental agreement.pdf', d.email, `Your signed rental agreement, ${form.name}`, l, form.name, 'signed rental agreement');
  }
  await noteRental(cid, w, out.ok
    ? `Signed rental agreement ${how === 'text' ? 'texted' : 'emailed'} to the customer at ${how === 'text' ? phoneText(d.phone) : d.email}.`
    : `The signed rental agreement was not ${how === 'text' ? 'texted' : 'emailed'} to the customer. ${out.reason ?? ''}`.trim(), user);
  return out;
}

/** What the list and the panels show of one. Never the license or the card. */
const shown = (r: RowDataPacket) => {
  const d = JSON.parse(String(r.data)) as Partial<Rental>;
  return { id: Number(r.id), carId: Number(r.car_id), carNo: d.carNo ?? '', vehicle: d.vehicle ?? '', plate: d.plate ?? '', by: r.signer_name, at: r.signed_at, staff: r.user_name,
    name: d.name ?? '', phone: d.phone ? phoneText(d.phone) : '', email: d.email ?? '', claim: d.claim ?? '',
    outOn: r.out_day, dueOn: r.due_day, backOn: r.back_day, miles: d.miles ?? null, fuel: d.fuel ?? '',
    backMiles: r.back_miles, backFuel: r.back_fuel, backNote: r.back_note, backBy: r.back_by, hasPdf: !!r.storage_key,
    leadId: r.lead_moved ? null : r.lead_id, roId: r.ro_moved ? null : r.file_id, ref: r.ro_number && !r.ro_moved ? `RO ${r.ro_number}` : r.lead_number && !r.lead_moved ? `Lead ${r.lead_number}` : '' };
};
const LIST = `SELECT n.*, DATE_FORMAT(n.out_on, '%Y-%m-%d') AS out_day, DATE_FORMAT(n.due_on, '%Y-%m-%d') AS due_day, DATE_FORMAT(n.back_on, '%Y-%m-%d') AS back_day,
    l.lead_number, (l.moved_to_company_id IS NOT NULL OR l.deleted_at IS NOT NULL) AS lead_moved, r.id AS file_id, r.ro_number, r.moved_to_company_id IS NOT NULL AS ro_moved
  FROM rentals n LEFT JOIN leads l ON l.id = n.lead_id LEFT JOIN repair_orders r ON r.id = COALESCE(n.ro_id, l.ro_id)`;

export async function registerRentals(app: FastifyInstance): Promise<void> {

  /** Everything here is for the people who can hand a customer the agreement. */
  const staff = (req: Parameters<typeof requireCompany>[0], reply: FastifyReply): Ctx | null => {
    const ctx = requireCompany(req, reply);
    if (ctx && !ctx.caps.signWorkOrders) { void reply.code(403).send({ error: 'Your role cannot use the Rental tab.' }); return null; }
    return ctx;
  };
  /** What a thrown sentence says, in the shape the screens read. Anything else is a fault, and goes up. */
  const refused = (reply: FastifyReply, e: unknown) => {
    const x = e as { statusCode?: number; message: string; field?: string };
    if (!x.statusCode || x.statusCode >= 500) throw e;
    return reply.code(x.statusCode).send({ error: x.message, field: x.field });
  };
  const idOf = (req: { params: unknown }) => Number((req.params as { id: string }).id);

  /* ------------------------------------------------------------- the tab */

  const cars = (cid: number) => tq<RowDataPacket[]>(cid, `SELECT c.id, c.car_no AS carNo, c.vehicle, c.plate, c.vin, c.miles, c.fuel, c.retired_at IS NOT NULL AS retired,
      (SELECT MAX(n.id) FROM rentals n WHERE n.car_id = c.id AND n.back_on IS NULL) AS outId
    FROM rental_cars c ORDER BY LENGTH(c.car_no), c.car_no, c.id`);

  app.get('/api/rentals', async (req, reply) => {
    const q = req.query as { lead?: string; ro?: string };
    if (q.lead || q.ro) {
      /* The panel on a lead or a file. */
      const ctx = requireCompany(req, reply);
      if (!ctx) return;
      const s = await subject(ctx, reply, q, false, what);
      if (!s) return reply;
      const rows = await tq<RowDataPacket[]>(ctx.company!.id, `${LIST} WHERE (n.lead_id = ? OR n.ro_id = ?) ORDER BY n.id DESC`, [s.leadId, s.roId]);
      const open = !(s.on === 'lead' ? s.lead!.moved_to_company_id || s.lead!.deleted_at : s.ro!.moved_to_company_id), can = ctx.caps.signWorkOrders;
      return { canSign: can && open && !s.ro?.voided_at && !s.ro?.closed_at, canSend: can, canText: can && await smsOn(ctx.company!.id),
        rentals: rows.map(r => { const x = shown(r); return can ? x : { ...x, phone: '', email: '' }; }) };
    }
    const ctx = staff(req, reply);
    if (!ctx) return;
    const cid = ctx.company!.id;
    const [list, open, past] = await Promise.all([cars(cid),
      tq<RowDataPacket[]>(cid, `${LIST} WHERE n.back_on IS NULL ORDER BY n.id DESC`),
      tq<RowDataPacket[]>(cid, `${LIST} WHERE n.back_on IS NOT NULL ORDER BY n.back_on DESC, n.id DESC LIMIT 300`)]);
    return { today: todayOf(ctx), cars: list, out: open.map(shown), back: past.map(shown), fuel: FUEL, canText: await smsOn(cid),
      problem: rentalProblem(await shownRental(cid)) };
  });

  /** Find the lead or open file an agreement is for. */
  app.get('/api/rentals/find', async (req, reply) => {
    const ctx = staff(req, reply);
    if (!ctx) return;
    const cid = ctx.company!.id, q = String((req.query as { q?: string }).q ?? '').trim().slice(0, 60);
    if (q.length < 2) return { found: [] };
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`, digits = q.replace(/\D/g, '');
    const phone = digits.length >= 4 ? `%${digits}%` : null;
    const ph = (c: string) => `REGEXP_REPLACE(COALESCE(${c}, ''), '[^0-9]', '') LIKE ?`;
    const files = await tq<RowDataPacket[]>(cid, `
      SELECT r.id, r.ro_number, c.name, v.year, v.make, v.model FROM repair_orders r LEFT JOIN clients c ON c.id = r.client_id LEFT JOIN vehicles v ON v.id = r.vehicle_id
       WHERE r.closed_at IS NULL AND r.voided_at IS NULL AND r.moved_to_company_id IS NULL AND (r.ro_number LIKE ? OR c.name LIKE ? OR ${ph('c.phone')})
       ORDER BY r.id DESC LIMIT 12`, [like, like, phone]);
    const leads = await tq<RowDataPacket[]>(cid, `
      SELECT id, lead_number, CONCAT_WS(' ', first_name, last_name) AS name, vehicle_text FROM leads
       WHERE ro_id IS NULL AND deleted_at IS NULL AND moved_to_company_id IS NULL
         AND (lead_number LIKE ? OR CONCAT_WS(' ', first_name, last_name) LIKE ? OR ${ph('phone')}) ORDER BY id DESC LIMIT 12`, [like, like, phone]);
    const found: Array<{ ro?: number; lead?: number; name: string; about: string }> = [];
    for (const r of files) {
      if (await mayTouch(ctx, Number(r.id))) found.push({ ro: Number(r.id), name: String(r.name ?? 'No name'), about: [`RO ${r.ro_number}`, [r.year, r.make, r.model].filter(Boolean).join(' ')].filter(Boolean).join(', ') });
    }
    for (const l of leads) found.push({ lead: Number(l.id), name: String(l.name), about: [`Lead ${l.lead_number}`, l.vehicle_text].filter(Boolean).join(', ') });
    return { found };
  });

  /* ------------------------------------------------------------ the cars */

  const readCar = (raw: unknown): { ok: { carNo: string; vehicle: string; plate: string; vin: string } } | { field: string; error: string } => {
    const b = (raw ?? {}) as Record<string, unknown>;
    const t = (k: string, max: number) => String(b[k] ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
    const c = { carNo: t('carNo', 32), vehicle: t('vehicle', 120), plate: t('plate', 16).toUpperCase(), vin: t('vin', 24).toUpperCase() };
    if (!c.carNo) return { field: 'carNo', error: 'Enter the rental number.' };
    if (!c.plate) return { field: 'plate', error: 'Enter the plate.' };
    if (c.vin && !vinOk(c.vin)) return { field: 'vin', error: c.vin.length === 17 ? 'This VIN is not valid. Check it against the car.' : 'A VIN has 17 characters.' };
    return { ok: c };
  };
  const sameNumber = (cid: number, carNo: string, not: number) =>
    tqOne<RowDataPacket>(cid, 'SELECT id FROM rental_cars WHERE car_no = ? AND id <> ? AND retired_at IS NULL', [carNo, not]);
  const logCar = (req: Parameters<typeof actorFrom>[0], cid: number, id: number, label: string, changes: Array<{ field: string; from: string | null; to: string | null }>) =>
    audit(cid, actorFrom(req), { entity: 'rental_car', entityId: id, action: 'rental_car', area: 'Rental', label, changes }).catch(() => undefined);

  app.post('/api/rental-cars', async (req, reply) => {
    const ctx = staff(req, reply);
    if (!ctx) return;
    const cid = ctx.company!.id, got = readCar(req.body);
    if (!('ok' in got)) return reply.code(400).send(got);
    const c = got.ok;
    if (await sameNumber(cid, c.carNo, 0)) return reply.code(409).send({ field: 'carNo', error: `Rental ${c.carNo} is already on the list.` });
    const r = await texec(cid, 'INSERT INTO rental_cars (car_no, vehicle, plate, vin) VALUES (?, ?, ?, ?)', [c.carNo, c.vehicle, c.plate, c.vin]);
    await logCar(req, cid, r.insertId, `Rental car ${c.carNo} added`, [{ field: 'Car', from: null, to: [c.vehicle, c.plate, c.vin].filter(Boolean).join(', ') }]);
    return { ok: true, car: { id: r.insertId, ...c, miles: null, fuel: null, retired: 0, outId: null } };
  });

  app.put('/api/rental-cars/:id', async (req, reply) => {
    const ctx = staff(req, reply);
    if (!ctx) return;
    const cid = ctx.company!.id, id = idOf(req), b = (req.body ?? {}) as { retired?: boolean };
    const was = await tqOne<RowDataPacket>(cid, 'SELECT * FROM rental_cars WHERE id = ?', [id]);
    if (!was) return reply.code(404).send({ error: 'No such car' });
    if (typeof b.retired === 'boolean') {
      if (b.retired && await tqOne<RowDataPacket>(cid, 'SELECT id FROM rentals WHERE car_id = ? AND back_on IS NULL', [id])) return reply.code(409).send({ error: 'This car is out. Check it in first.' });
      if (!b.retired && await sameNumber(cid, String(was.car_no), id)) return reply.code(409).send({ error: `Another car now has the number ${was.car_no}. Change that one first.` });
      await texec(cid, `UPDATE rental_cars SET retired_at = ${b.retired ? 'NOW()' : 'NULL'} WHERE id = ?`, [id]);
      await logCar(req, cid, id, `Rental car ${was.car_no} ${b.retired ? 'taken off' : 'put back on'} the list`, []);
      return { ok: true };
    }
    const got = readCar(req.body);
    if (!('ok' in got)) return reply.code(400).send(got);
    const c = got.ok;
    if (await sameNumber(cid, c.carNo, id)) return reply.code(409).send({ field: 'carNo', error: `Rental ${c.carNo} is already on the list.` });
    await texec(cid, 'UPDATE rental_cars SET car_no = ?, vehicle = ?, plate = ?, vin = ? WHERE id = ?', [c.carNo, c.vehicle, c.plate, c.vin, id]);
    await logCar(req, cid, id, `Rental car ${c.carNo} changed`, ([['Number', was.car_no, c.carNo], ['Vehicle', was.vehicle, c.vehicle], ['Plate', was.plate, c.plate], ['VIN', was.vin, c.vin]] as Array<[string, string, string]>)
      .filter(x => x[1] !== x[2]).map(([field, from, to]) => ({ field, from: from || null, to: to || null })));
    return { ok: true };
  });

  /* --------------------------------------------------------- signing one */

  /** A lead, a file, or a customer with neither. */
  const about = async (ctx: Ctx, reply: FastifyReply, q: { lead?: unknown; ro?: unknown; new?: unknown }): Promise<Subject | null> => {
    if (q.new && ctx.caps.signWorkOrders) return { leadId: null, roId: null, on: 'lead', lead: null, ro: null };
    return subject(ctx, reply, q, true, what);
  };

  app.get('/api/rental/start', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    const cid = ctx.company!.id;
    const s = await about(ctx, reply, req.query as Record<string, string>);
    if (!s) return reply;
    const form = await shownRental(cid), problem = rentalProblem(form);
    if (problem) return reply.code(409).send({ error: problem });

    const { lead: l, ro: r } = s, either = [s.leadId, s.roId];
    const any = !!(s.leadId || s.roId);
    const last = async (table: 'work_orders' | 'rentals') => {
      const x = any ? await tqOne<RowDataPacket>(cid, `SELECT data FROM ${table} WHERE lead_id = ? OR ro_id = ? ORDER BY id DESC LIMIT 1`, either) : null;
      return x ? JSON.parse(String(x.data)) as Record<string, unknown> : null;
    };
    const money = (c: unknown) => c === null || c === undefined ? '' : (Number(c) / 100).toFixed(2);
    const typed = (d: Record<string, unknown> | null): Record<string, unknown> | null => d && { ...d, deductible: money(d.deductible), rentalDay: money(d.rentalDay), rentalMax: money(d.rentalMax) };
    const kept = s.leadId ? await tqOne<RowDataPacket>(cid, 'SELECT data FROM work_order_drafts WHERE lead_id = ? AND data IS NOT NULL', [s.leadId]) : null;
    /* The work order, filled in or signed, then the last agreement. */
    const old = [kept ? JSON.parse(String(kept.data)) as Record<string, unknown> : null, typed(await last('work_orders')), typed(await last('rentals'))];
    const prior = old[2] as Partial<Rental> | null;
    const first = (...v: unknown[]) => String(v.find(x => x !== null && x !== undefined && String(x).trim() !== '') ?? '');
    const was = (k: string) => first(...old.map(o => o?.[k]));
    const retail = r && r.kind !== 'wholesale' ? r : null;
    return {
      ref: r ? `RO ${r.ro_number}` : l ? `Lead ${l.lead_number}` : 'No lead or file', shop: ctx.company!.name, staff: ctx.user.name,
      leads: ctx.features.has('leads') && ctx.caps.viewLeads, canText: await smsOn(cid), today: todayOf(ctx),
      cars: (await cars(cid)).filter(c => !Number(c.retired)), fuel: FUEL, cards: CARDS,
      form: { title: form.title, name: form.name, fed: form.fed, address: form.address, phone: form.phone, logo: form.logo ? `data:image/jpeg;base64,${form.logo}` : '', blocks: form.blocks, hash: form.hash },
      values: {
        name: first(retail?.name, old[0]?.name, [l?.first_name, l?.last_name].filter(Boolean).join(' '), was('name')),
        phone: first(retail?.phone, l?.phone, was('phone')), email: first(retail?.email, l?.email, was('email')),
        street: first(retail?.address, l?.address, was('street')), city: first(retail?.city, l?.city, was('city')),
        state: first(retail?.state, l?.addr_state, was('state')), zip: first(retail?.zip, l?.zip, was('zip')),
        insurer: first(r?.insurer, was('insurer')), policy: first(r?.policy_number, was('policy')), claim: first(r?.claim_number, was('claim')),
        lossDate: first(r?.date_of_loss, was('lossDate')), deductible: first(Number(r?.deductible_cents) ? money(r!.deductible_cents) : '', was('deductible')),
        rentalDay: was('rentalDay'), rentalMax: was('rentalMax'),
        dlState: first(prior?.dlState), dlNumber: first(prior?.dlNumber), outOn: todayOf(ctx)
      }
    };
  });

  app.post('/api/rental/check', async (req, reply) => {
    const ctx = staff(req, reply);
    if (!ctx) return;
    const got = readRental((req.body ?? {}) as Record<string, unknown>, todayOf(ctx));
    if (!('ok' in got)) return reply.code(400).send(got);
    const out = await tqOne<RowDataPacket>(ctx.company!.id, 'SELECT signer_name FROM rentals WHERE car_id = ? AND back_on IS NULL', [got.ok.carId]);
    return out ? reply.code(409).send({ field: 'carId', error: `This car is out with ${out.signer_name}. Check it in first, or pick another.` }) : { ok: true };
  });

  app.post('/api/rental', { bodyLimit: 1_500_000 }, async (req, reply) => {
    const ctx = staff(req, reply);
    if (!ctx) return;
    const cid = ctx.company!.id, user = { id: ctx.user.id, name: ctx.user.name };
    const b = (req.body ?? {}) as { lead?: number; ro?: number; new?: boolean; key?: string; hash?: string; answers?: Record<string, unknown>;
      initials?: string; signer?: string; signature?: string; text?: boolean; email?: boolean };
    const s = await about(ctx, reply, b);
    if (!s) return reply;
    const key = String(b.key ?? '');
    if (!/^[A-Za-z0-9-]{16,40}$/.test(key)) return reply.code(400).send({ error: 'Reload the page and try again.' });
    /* The answer to the first press was lost on the way back. It is already saved. */
    const done = async () => {
      const w = await tqOne<RowDataPacket>(cid, 'SELECT id FROM rentals WHERE sign_key = ? AND user_id = ?', [key, user.id]);
      return w ? { ok: true, id: Number(w.id), again: true, sent: [] } : null;
    };
    const already = await done();
    if (already) return already;

    const form = await shownRental(cid), problem = rentalProblem(form);
    if (problem) return reply.code(409).send({ error: problem });
    if (b.hash !== form.hash) return reply.code(409).send({ error: 'The shop changed the rental agreement while this was open. Reload the page so the customer reads the current one.' });
    const got = readRental(b.answers ?? {}, todayOf(ctx));
    if (!('ok' in got)) return reply.code(400).send(got);
    const signer = String(b.signer ?? '').replace(/\s+/g, ' ').trim();
    if (!/\S+\s+\S+/.test(signer) || signer.length > 120) return reply.code(400).send({ error: 'Type your first and last name.' });
    const initials = String(b.initials ?? '').trim().toUpperCase(), needs = form.blocks.some(x => x.kind === 'initial');
    if (needs && !/^\p{L}[\p{L}.\s-]{0,7}$/u.test(initials)) return reply.code(400).send({ error: 'Add your initials.' });
    if (b.email && !got.ok.email) return reply.code(400).send({ error: 'There is no email address on the agreement.' });
    let sig;
    try { sig = await signatureJpeg(b.signature); } catch (e) { return refused(reply, e); }
    const car = await tqOne<RowDataPacket>(cid, 'SELECT * FROM rental_cars WHERE id = ? AND retired_at IS NULL', [got.ok.carId]);
    if (!car) return reply.code(409).send({ field: 'carId', error: 'That car is not on the list any more. Pick another.' });
    const d: Rental = { ...got.ok, carNo: String(car.car_no), vehicle: String(car.vehicle), plate: String(car.plate), vin: String(car.vin) };

    const tz = ctx.company!.timezone || 'America/Chicago', at = new Date();
    const ref = s.ro ? `RO ${s.ro.ro_number}` : s.lead ? `Lead ${s.lead.lead_number}` : `Rental ${d.carNo}`;
    const pdf = rentalPdf({ form, d, initials, signer, sig, logo: await logoPicture(form.logo), by: user.name, ref,
      signedDay: at.toLocaleDateString('en-US', { timeZone: tz, month: '2-digit', day: '2-digit', year: 'numeric' }),
      signedText: at.toLocaleString('en-US', { timeZone: tz, month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) });
    const file = storageKey(cid, 'pdf');
    let id: number;
    try {
      await writeBuffer(file, pdf);
      id = await withTenantTx(cid, async c => {
        /* The car is held while this runs, so two agreements cannot both take it. */
        await c.query('SELECT id FROM rental_cars WHERE id = ? FOR UPDATE', [d.carId]);
        const [w] = await c.query<ResultSetHeader>(`
          INSERT INTO rentals (car_id, lead_id, ro_id, data, wording, initials, signer_name, signed_at, out_on, due_on, storage_key, copy_text, copy_email, sign_key, user_id, user_name)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM rentals x WHERE x.car_id = ? AND x.back_on IS NULL)`,
          [d.carId, s.leadId, s.roId, JSON.stringify(d), JSON.stringify({ title: form.title, name: form.name, fed: form.fed, address: form.address, phone: form.phone, wording: form.wording }),
           needs ? initials : null, signer, at, d.outOn, d.dueOn || null, file, b.text ? 1 : 0, b.email ? 1 : 0, key, user.id, user.name, d.carId]);
        if (!w.affectedRows) {
          const who = await holding(c, d.carId);
          throw Object.assign(new Error(`This car is out with ${who?.signer_name ?? 'another customer'}. Check it in first, or pick another.`), { statusCode: 409, taken: true, field: 'carId' });
        }
        await c.query('UPDATE rental_cars SET miles = ?, fuel = ? WHERE id = ?', [d.miles, d.fuel, d.carId]);
        if (s.roId) await c.query("UPDATE repair_orders SET rental_provider = 'Loaner' WHERE id = ? AND COALESCE(rental_provider, '') = ''", [s.roId]);
        return w.insertId;
      });
    } catch (e) {
      await removeFile(file);
      /* A second press waits for the first and then finds its own agreement holding the car. */
      if ((e as { taken?: boolean }).taken || (e as { code?: string }).code === 'ER_DUP_ENTRY') { const was = await done(); if (was) return was; }
      return refused(reply, e);
    }

    const differs = s.ro?.rental_provider && s.ro.rental_provider !== 'Loaner' ? ` The file says the rental is ${s.ro.rental_provider}.` : '';
    await logSend(cid, { lead_id: s.leadId, ro_id: s.roId }, `Rental agreement signed by ${signer} for rental car ${d.carNo}, plate ${d.plate}.${differs}`, user);
    await audit(cid, actorFrom(req), { entity: s.on === 'ro' ? 'ro' : s.leadId ? 'lead' : 'rental', entityId: s.on === 'ro' ? s.roId! : s.leadId ?? id, roId: s.roId ?? undefined,
      action: 'rental_signed', area: 'Rental', label: `Rental agreement signed by ${signer}, ${ref}`, changes: [{ field: 'Rental car', from: null, to: d.carNo! }] }).catch(e => req.log.error(e));

    const sent: Array<{ how: string; ok: boolean; reason: string | null }> = [];
    const w = await tqOne<Row>(cid, 'SELECT * FROM rentals WHERE id = ?', [id]);
    for (const how of ['text', 'email'] as const) {
      if (!b[how]) continue;
      const r = await toCustomer(cid, w!, how, true, user).catch(e => { req.log.error(e); return { ok: false, reason: 'It did not send.' }; });
      sent.push({ how, ...r });
    }
    return { ok: true, id, sent };
  });

  /* ------------------------------------------------------- one agreement */

  async function one(ctx: Ctx, reply: FastifyReply, id: number): Promise<Row | null> {
    const w = await tqOne<Row>(ctx.company!.id, 'SELECT * FROM rentals WHERE id = ?', [id]);
    if (!w) { void reply.code(404).send({ error: 'No such rental agreement' }); return null; }
    return w;
  }
  const fileName = (w: { signer_name: string }) => `Signed rental agreement ${w.signer_name}`;

  /* It holds a license number, so only the people who take them can open it. */
  app.get('/api/rentals/:id/pdf', async (req, reply) => {
    const ctx = staff(req, reply);
    const w = ctx && await one(ctx, reply, idOf(req));
    return w ? sendSigned(reply, w.storage_key, fileName(w), (req.query as { download?: string }).download === '1') : reply;
  });

  app.post('/api/rentals/:id/send', async (req, reply) => {
    const ctx = staff(req, reply);
    const w = ctx && await one(ctx, reply, idOf(req));
    if (!w) return reply;
    const to = (req.body as { to?: string } | null)?.to;
    if (to !== 'text' && to !== 'email') return reply.code(400).send({ error: 'Pick text or email.' });
    if (!w.storage_key) return reply.code(409).send({ error: 'That agreement is no longer kept.' });
    const r = await toCustomer(ctx!.company!.id, w, to, Number(w.copy_text) === 1, { id: ctx!.user.id, name: ctx!.user.name });
    return r.ok ? { ok: true } : reply.code(409).send({ error: r.reason ?? 'It did not send.' });
  });

  app.post('/api/rentals/:id/back', async (req, reply) => {
    const ctx = staff(req, reply);
    if (!ctx) return;
    const cid = ctx.company!.id, id = idOf(req), b = (req.body ?? {}) as Record<string, unknown>;
    const on = String(b.on ?? ''), miles = String(b.miles ?? '').replace(/[,\s]/g, ''), fuel = String(b.fuel ?? '');
    if (!realDay(on) || on > todayOf(ctx)) return reply.code(400).send({ error: 'Enter the check in date. It cannot be in the future.' });
    if (!/^\d{1,7}$/.test(miles)) return reply.code(400).send({ error: 'Enter the odometer reading.' });
    if (!FUEL.includes(fuel)) return reply.code(400).send({ error: 'Pick the fuel level.' });
    try {
      await checkIn(cid, id, { on, miles: Number(miles), fuel, note: String(b.note ?? '').trim().slice(0, 1000) }, { id: ctx.user.id, name: ctx.user.name });
    } catch (e) { return refused(reply, e); }
    await audit(cid, actorFrom(req), { entity: 'rental', entityId: id, action: 'rental_back', area: 'Rental', label: 'Rental car checked in',
      changes: [{ field: 'Checked in', from: null, to: on }] }).catch(e => req.log.error(e));
    return { ok: true };
  });

  /** Checked in by mistake. */
  app.post('/api/rentals/:id/out-again', async (req, reply) => {
    const ctx = staff(req, reply);
    const w = ctx && await one(ctx, reply, idOf(req));
    if (!w) return reply;
    const cid = ctx!.company!.id, d = JSON.parse(w.data) as Rental;
    if (!w.back_on) return { ok: true };
    const [car] = await tq<RowDataPacket[]>(cid, 'SELECT retired_at, (SELECT MAX(id) FROM rentals WHERE car_id = c.id) AS newest FROM rental_cars c WHERE id = ?', [w.car_id]);
    if (!car || car.retired_at) return reply.code(409).send({ error: 'That car is off the list. Put it back on first.' });
    if (Number(car.newest) !== w.id) return reply.code(409).send({ error: 'That car has been rented again since.' });
    await texec(cid, 'UPDATE rentals SET back_on = NULL, back_miles = NULL, back_fuel = NULL, back_note = NULL, back_by = NULL WHERE id = ?', [w.id]);
    await noteRental(cid, w, `Rental car ${d.carNo} is still out. The check in was a mistake.`, { id: ctx!.user.id, name: ctx!.user.name });
    await audit(cid, actorFrom(req), { entity: 'rental', entityId: w.id, action: 'rental_back', area: 'Rental', label: 'Rental check in undone',
      changes: [{ field: 'Checked in', from: 'yes', to: null }] }).catch(e => req.log.error(e));
    return { ok: true };
  });

  /* ---------------------------------------------- the customer's own link */

  const linked = async (code: string) => {
    const l = readLink(code, 'rental');
    const w = l && await tqOne<Row>(l.cid, 'SELECT * FROM rentals WHERE id = ?', [l.id]).catch(() => null);
    return w && w.storage_key && await fileExists(w.storage_key) ? { cid: l!.cid, w } : null;
  };
  app.get('/r/:code', async (req, reply) => {
    const code = (req.params as { code: string }).code;
    reply.type('text/html').header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');
    const got = await linked(code);
    if (!got) {
      return reply.code(404).send(page('This link has stopped working', `<h1>This link has stopped working</h1>
        <p>Links to a signed rental agreement work for ${LINK_DAYS} days. Call the shop and ask them to send it again.</p>`));
    }
    const form = await shownRental(got.cid);
    return page(`Your signed rental agreement, ${form.name}`, `<h1>Your signed rental agreement</h1><p>${esc(form.name)}</p>
      <a class="b" href="/r/${esc(code)}/pdf">Open the signed copy (PDF)</a><p>Save or print it if you want to keep it. This link works for ${LINK_DAYS} days after it was sent.</p>
      <p>Questions? Call <a href="tel:${esc(form.phone.replace(/[^\d+]/g, ''))}">${esc(form.phone)}</a>.</p>`);
  });
  app.get('/r/:code/pdf', async (req, reply) => {
    reply.header('referrer-policy', 'no-referrer');
    const got = await linked((req.params as { code: string }).code);
    if (!got) return reply.code(404).send({ error: 'This link has stopped working. Call the shop and ask them to send it again.' });
    return sendSigned(reply, got.w.storage_key, fileName(got.w), false);
  });

  /* -------------------------------------------------------- the wording */

  const admin = (req: Parameters<typeof requireCompany>[0], reply: FastifyReply): Ctx | null => {
    const ctx = requireCompany(req, reply);
    if (ctx && !ctx.caps.admin) { void reply.code(403).send({ error: 'Owner only' }); return null; }
    return ctx;
  };
  app.get('/api/config/rental', async (req, reply) => {
    const ctx = admin(req, reply);
    if (!ctx) return;
    return { ...await savedRental(ctx.company!.id), locations: await adminLocations(ctx.user.id, ctx.company!.id) };
  });
  app.put('/api/config/rental', async (req, reply) => {
    const ctx = admin(req, reply);
    if (!ctx) return;
    const cid = ctx.company!.id, b = (req.body ?? {}) as { title?: string; wording?: string; alsoAt?: number[] };
    const form = { title: String(b.title ?? '').trim().slice(0, 80), wording: String(b.wording ?? '').replace(/\r\n?/g, '\n').trim() };
    if (!form.wording) return reply.code(400).send({ error: 'Paste the wording the customer agrees to.' });
    const json = JSON.stringify(form);
    if (Buffer.byteLength(json) > 60000) return reply.code(400).send({ error: 'The wording is too long.' });
    const allowed = new Map((await adminLocations(ctx.user.id, cid)).map(l => [l.id, l.name]));
    const also = [...new Set((Array.isArray(b.alsoAt) ? b.alsoAt : []).map(Number))].filter(id => allowed.has(id));
    for (const id of [cid, ...also]) {
      const was = await savedRental(id);
      await putSetting(id, RENTAL_KEY, json);
      await audit(id, actorFrom(req), { entity: 'setting', entityId: 0, action: 'rental_form', area: 'Setup', label: 'Rental agreement wording saved',
        changes: [{ field: 'Wording', from: was.wording || null, to: form.wording }] }).catch(e => req.log.error(e));
    }
    return { ok: true, elsewhere: also.map(id => allowed.get(id)) };
  });
}
