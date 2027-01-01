import { confirmations, nextBy } from '../lib/confirm';
import { comingIn, noDateYet, SCHEDULED_SLOT } from '../lib/coming';
import { FastifyInstance } from 'fastify';
import { RowDataPacket } from 'mysql2/promise';
import { tq } from '../db/tenant';
import { requireCompany, requireFeature } from '../middleware/context';
import { mayBook, scrubCustomer, scrubMoney } from '../permissions';
import { openMentionCounts } from '../lib/mentions';
import { stagesFor } from '../lib/extinvoices';

interface BoardRow extends RowDataPacket {
  id: number; ro_number: string; status_slot: string | null; status_since: Date | null;
  on_hold: number; hold_reason: string | null; hold_owner: string | null; claim_number: string | null;
  repair_path: string; ro_type: string; opened_at: Date; promised_at: Date | null; target_days: number | null;
  amount_cents: number; labor_hours: string;
  delivered_at: Date | null; closed_at: Date | null; paid_at: Date | null;
  close_date: string | null; paid: number;
  rental_cost_cents: number; voided_days: number;
  total_loss_at: Date | null; total_loss_note: string | null;
  cancelled_at: Date | null; cancelled_note: string | null;
  customer_name: string | null; customer_phone: string | null; insurer_name: string | null;
  customer_email: string | null; customer_addr: string | null; customer_city: string | null;
  customer_state: string | null; customer_zip: string | null;
  client_kind: 'retail' | 'wholesale' | 'insurance' | null;
  vin: string | null; year: number | null; make: string | null; model: string | null;
  color: string | null; plate: string | null; plate_state: string | null; status_by: string | null;
  status_label: string | null; customer_label: string | null; group_id: string | null;
  group_label: string | null; lane_key: string | null; kind: string | null;
  age_yellow_hours: number | null; age_red_hours: number | null;
  parts_waiting: number; supp_open: number;
}

export async function registerBoard(app: FastifyInstance): Promise<void> {

  /**
   * Find a file anywhere — open, picked up, closed at any age, voided. The board
   * payload only carries open files, or the last 90 days of closed ones, so the
   * search box on its own could never reach an older car. This is what it asks
   * when nothing on screen matches. Same technician scope as the board.
   */
  app.get('/api/board/find', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!requireFeature(ctx, 'board', reply)) return;

    const raw = String((req.query as { q?: string }).q ?? '').trim();
    if (raw.length < 3) return { files: [] };
    const like = '%' + raw.replace(/[\\%_]/g, m => '\\' + m) + '%';

    const params: unknown[] = [like, like, like, like];
    let scope = '';
    if (!ctx.caps.seesAllRepairOrders) {
      scope = ' AND EXISTS (SELECT 1 FROM ro_assignments a WHERE a.ro_id = r.id AND a.user_id = ?)';
      params.push(ctx.user.id);
    }

    const files = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT r.id, r.ro_number, r.opened_at, r.close_date, r.closed_at, r.voided_at, r.moved_to_company_id,
             v.vin, v.plate, v.color,
             TRIM(CONCAT_WS(' ', v.year, v.make, v.model)) AS vehicle,
             s.label AS status_label
      FROM repair_orders r
      LEFT JOIN vehicles v ON v.id = r.vehicle_id
      LEFT JOIN statuses s ON s.slot_id = r.status_slot
      WHERE (r.ro_number LIKE ? OR v.vin LIKE ? OR v.plate LIKE ? OR r.claim_number LIKE ?)${scope}
      ORDER BY r.opened_at DESC
      LIMIT 25`, params);

    return { files };
  });

  /**
   * The whole board in one payload. A shop with a few hundred open files is
   * well under a megabyte; pagination lives in the client.
   */
  app.get('/api/board', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!requireFeature(ctx, 'board', reply)) return;

    const q = req.query as { closed?: string; since?: string };
    const wantClosed = q.closed === '1';

    const params: unknown[] = [];
    let scope = '';

    // Technicians see only the files assigned to them, when the shop says so.
    if (!ctx.caps.seesAllRepairOrders) {
      scope = ` AND EXISTS (SELECT 1 FROM ro_assignments a WHERE a.ro_id = r.id AND a.user_id = ?)`;
      params.push(ctx.user.id);
      /* A totalled car leaves the technicians' lists but keeps its assignments:
         nobody is unassigned, the work simply is not theirs any more. Anyone who
         sees the whole board still sees it, at the head of the board. */
      scope += ' AND r.total_loss_at IS NULL AND r.cancelled_at IS NULL';
    }

    /* A file is off the board if EITHER stamp is set: `closed_at` is the pickup
       moment, `close_date` is the books date and the flag for "closed properly".
       Older and imported files can carry the books date with no pickup stamp, and
       reading only `closed_at` left those sitting on the open board. */
    const CLOSED_ANY = '(r.close_date IS NOT NULL OR r.closed_at IS NOT NULL)';
    /* Closed ADDS the last 90 days of closed files to the open board; it used to
       replace it, so ticking Closed took every open file (Complete included)
       off the screen. */
    const OPEN_ONLY = 'r.close_date IS NULL AND r.closed_at IS NULL';
    const closedClause = wantClosed
      ? `r.voided_at IS NULL AND ((${OPEN_ONLY}) OR (${CLOSED_ANY}
         AND COALESCE(r.close_date, DATE(r.closed_at)) > DATE_SUB(CURDATE(), INTERVAL 90 DAY)))`
      : `${OPEN_ONLY} AND r.voided_at IS NULL`;

    const rows = await tq<BoardRow[]>(ctx.company!.id, `
      SELECT
        r.id, r.ro_number, r.status_slot, r.status_since, r.on_hold, r.hold_reason, r.hold_owner,
        r.claim_number, r.repair_path, r.ro_type, r.opened_at, r.promised_at, r.target_days,
        r.amount_cents, r.labor_hours, r.sales2_user_id, r.sales3_user_id,
        c.name AS customer_name, c.phone AS customer_phone, c.kind AS client_kind,
        /* Contact details. Selected for everyone and then stripped by
           scrubCustomer for anyone without the capability — one query, one
           gate, rather than two query shapes to keep in step. */
        c.email AS customer_email, c.address AS customer_addr, c.city AS customer_city,
        c.state AS customer_state, c.zip AS customer_zip,
        ins.name AS insurer_name,
        v.vin, v.year, v.make, v.model, v.color, v.plate, v.plate_state,
        s.label AS status_label, s.customer_label, s.group_id, s.lane_key, s.kind,
        s.age_yellow_hours, s.age_red_hours,
        r.close_date, r.paid, r.total_loss_at, r.total_loss_note, r.cancelled_at, r.cancelled_note,
        r.delivered_at, r.closed_at, r.paid_at, r.rental_cost_cents,
        g.label AS group_label,
        (SELECT COUNT(*) FROM parts_lines p
          WHERE p.ro_id = r.id AND p.gating = 1
            AND p.state IN ('need','ordered','partial','backordered')) AS parts_waiting,
        (SELECT COUNT(*) FROM supplements sp
          WHERE sp.ro_id = r.id AND sp.state IN ('draft','sent','awaiting')) AS supp_open,
        (SELECT h.user_name FROM ro_status_history h
          WHERE h.ro_id = r.id ORDER BY h.id DESC LIMIT 1) AS status_by
      FROM repair_orders r
      LEFT JOIN clients c   ON c.id = r.client_id
      LEFT JOIN clients ins ON ins.id = r.insurer_client_id
      LEFT JOIN vehicles v  ON v.id = r.vehicle_id
      LEFT JOIN statuses s  ON s.slot_id = r.status_slot
      LEFT JOIN status_groups g ON g.group_id = s.group_id
      WHERE ${closedClause}${scope}
      ORDER BY r.opened_at DESC
    `, params);

    const assignments = await tq<Array<RowDataPacket & {
      ro_id: number; position_key: string; display_name: string | null; user_id: number | null;
    }>>(
      ctx.company!.id,
      `SELECT a.ro_id, a.position_key, a.display_name, a.user_id FROM ro_assignments a
       JOIN repair_orders r ON r.id = a.ro_id
       WHERE r.voided_at IS NULL${wantClosed ? '' : ' AND ' + OPEN_ONLY}`
    );

    const byRo = new Map<number, Record<string, string | null>>();
    // Who by name for display, and by id so the board can filter to one person.
    const idsByRo = new Map<number, Record<string, number | null>>();
    for (const a of assignments) {
      const m = byRo.get(a.ro_id) ?? {};
      m[a.position_key] = a.display_name;
      byRo.set(a.ro_id, m);

      const ids = idsByRo.get(a.ro_id) ?? {};
      ids[a.position_key] = a.user_id;
      idsByRo.set(a.ro_id, ids);
    }

    /* The second and third salesperson are columns on the file, not assignments. */
    if (rows.some(r => r.sales2_user_id || r.sales3_user_id)) {
      const staff = new Map((await tq<RowDataPacket[]>(ctx.company!.id, 'SELECT user_id, display_name FROM staff'))
        .map(s => [Number(s.user_id), String(s.display_name ?? '')]));
      for (const r of rows) for (const k of ['sales2', 'sales3'] as const) {
        const u = Number(r[k + '_user_id']);
        if (!u) continue;
        byRo.set(r.id, { ...byRo.get(r.id), [k]: staff.get(u) || null });
        idsByRo.set(r.id, { ...idsByRo.get(r.id), [k]: u });
      }
    }

    /* Who is still waiting on an answer, per file. One query for the page
       rather than one per row. */
    const mentionCounts = await openMentionCounts(ctx.company!.id, rows.map(x => Number(x.id)));
    /* The drop-off booked for a file: any still to come, and a missed one while
       the file is waiting for its car. */
    const drops = new Map<number, string>();
    if (rows.length && ctx.features.has('sched')) {
      const waiting = rows.filter(x => x.status_slot === SCHEDULED_SLOT).map(x => Number(x.id));
      const d = await tq<RowDataPacket[]>(ctx.company!.id, `SELECT ro_id, DATE_FORMAT(MAX(starts_at), '%Y-%m-%d %H:%i') AS at
        FROM appointments WHERE kind = 'drop' AND cancelled_at IS NULL AND ro_id IS NOT NULL
          AND (starts_at > NOW() OR ro_id IN (?)) GROUP BY ro_id`, [waiting.length ? waiting : [0]]);
      for (const x of d) drops.set(Number(x.ro_id), String(x.at));
    }
    /* Files with a customer's text nobody has read. */
    const texted = new Map<number, number>();
    if (ctx.features.has('sms') && ctx.caps.viewCustomerContact) {
      const t = await tq<RowDataPacket[]>(ctx.company!.id, `SELECT ro_id, COUNT(*) AS n FROM sms_messages
        WHERE direction = 'in' AND read_at IS NULL AND ro_id IS NOT NULL
          AND created_at > DATE_SUB(NOW(), INTERVAL 60 DAY) GROUP BY ro_id`).catch(() => []);
      for (const x of t) texted.set(Number(x.ro_id), Number(x.n));
    }
    /* Invoice stage from the shop's own invoicing database, where it is read. */
    const invStages = ctx.features.has('extinv')
      ? await stagesFor(ctx.company!.id, rows.map(x => Number(x.id))) : new Map();

    /* The last note somebody wrote, for "last update". Automatic lines are left
       out, or an import would read as somebody having been on the file. An
       internal note counts only for the people who can read them all: a date
       with no note behind it would tell everybody else one exists. */
    const lastNote = new Map<number, { at: Date; by: string | null }>();
    if (rows.length && ctx.caps.viewNotes) {
      const notes = await tq<RowDataPacket[]>(ctx.company!.id, `
        SELECT n.ro_id, n.created_at, n.user_name FROM ro_notes n
          JOIN (SELECT MAX(x.id) AS id FROM ro_notes x
                 WHERE x.ro_id IN (?) AND x.kind IN ('note','customer','insurance') AND (x.internal = 0 OR ? = 1)
                 GROUP BY x.ro_id) m ON m.id = n.id`,
        [rows.map(x => Number(x.id)), ctx.caps.viewInternalNotes ? 1 : 0]);
      for (const n of notes) lastNote.set(Number(n.ro_id), { at: n.created_at, by: n.user_name });
    }

    /* The next appointment on each car, and whether the customer has confirmed it. */
    const booked = ctx.features.has('sched') ? nextBy(await confirmations(ctx.company!.id, ctx.company!.timezone), 'roId') : new Map();

    const now = Date.now();
    const files = rows.map(r => {
      const note = lastNote.get(Number(r.id));
      const moved = r.status_since ?? r.opened_at;
      const byNote = !!note && new Date(note.at).getTime() >= new Date(moved).getTime();
      /* Booked in and not here yet: no clock runs. */
      const notHere = r.status_slot === SCHEDULED_SLOT;
      const sinceMs = r.status_since && !notHere ? now - new Date(r.status_since).getTime() : 0;
      const hoursInStatus = Math.floor(sinceMs / 3_600_000);
      /* Cycle time is in-to-ready. Once the car is ready the clock stops — it is
         not the shop's number any more, it is the customer's. Days spent voided
         never counted and still do not. */
      const cycleEnd = r.delivered_at ? new Date(r.delivered_at).getTime() : now;
      const daysInShop = notHere ? 0 : Math.max(0,
        Math.floor((cycleEnd - new Date(r.opened_at).getTime()) / 86_400_000) - Number(r.voided_days ?? 0));
      /* Ready to picked up is what a rental actually costs, so it runs on its own
         and only where there is a rental. */
      const rentalEnd = r.closed_at ? new Date(r.closed_at).getTime() : now;
      const rentalDays = Number(r.rental_cost_cents ?? 0) > 0
        ? Math.max(0, Math.floor((rentalEnd - new Date(r.opened_at).getTime()) / 86_400_000))
        : null;

      let age: 'ok' | 'yellow' | 'red' = 'ok';
      if (r.age_red_hours && hoursInStatus >= r.age_red_hours) age = 'red';
      else if (r.age_yellow_hours && hoursInStatus >= r.age_yellow_hours) age = 'yellow';

      /* Money first, then the customer's contact details. Two capabilities,
         two scrubs, because they answer different questions: what does this
         cost, and where does this person live. A production manager gets the
         first and not the second. */
      return scrubCustomer(scrubMoney({
        id: r.id,
        ro: r.ro_number,
        statusSlot: r.status_slot,
        status: r.status_label,
        customerStatus: r.customer_label,
        group: (r.total_loss_at || r.cancelled_at) ? 'lane_total_loss' : r.group_id,
        groupLabel: (r.total_loss_at || r.cancelled_at) ? 'Total loss & canceled' : r.group_label,
        /* The 00 lane is synthesised from the flag, never a status slot: a shop
           reconfiguring its board cannot break it, and the file keeps the slot
           it was sitting in. */
        lane: (r.total_loss_at || r.cancelled_at) ? 'total_loss' : r.lane_key,
        laneNumber: (r.total_loss_at || r.cancelled_at) ? '00' : null,
        totalLoss: !!r.total_loss_at,
        /* Canceled shares lane 00 and the red row with a total loss. */
        cancelled: !!r.cancelled_at,
        cancelledNote: r.cancelled_note,
        endOfRoad: !!(r.total_loss_at || r.cancelled_at),
        /* Somebody was tagged here and has not written back. The board draws a
           red triangle; the count matters because a file with five unanswered
           tags should not look like one with a single tag. */
        mentions: mentionCounts.get(Number(r.id)) ?? 0,
        invoice: invStages.get(Number(r.id)) ?? null,
        totalLossAt: r.total_loss_at,
        totalLossNote: r.total_loss_note,
        kind: r.kind,
        onHold: r.on_hold === 1,
        holdReason: r.hold_reason,
        holdOwner: r.hold_owner,
        repairPath: r.repair_path,
        roType: r.ro_type,
        customer: r.customer_name,
        phone: r.customer_phone,
        email: r.customer_email,
        address: r.customer_addr,
        city: r.customer_city,
        addr_state: r.customer_state,
        zip: r.customer_zip,
        insurer: r.insurer_name,
        /* Who is paying. A wholesale client is not a customer paying out of
           pocket, and the board said Customer Pay for both. */
        clientKind: r.client_kind,
        claimNumber: r.claim_number,
        statusSince: r.status_since,
        vehicle: [r.year, r.make, r.model].filter(Boolean).join(' ') || null,
        color: r.color,
        plate: r.plate,
        plateState: r.plate_state,
        vin: r.vin,
        statusBy: r.status_by,
        /* The later of the last status change and the last note. */
        updatedAt: byNote ? note!.at : moved,
        updatedBy: byNote ? note!.by : r.status_by,
        updatedHow: byNote ? 'note' : 'status',
        openedAt: r.opened_at,
        promisedAt: r.promised_at,
        /* The board needs to know a file is closed, not just that it is here:
           the closed view groups by it. */
        closeDate: r.close_date,
        closedAt: r.closed_at,
        paid: r.paid === 1,
        targetDays: r.target_days,
        daysInShop,
        /* True once the car is ready: the board should show a final figure, not a
           number that keeps climbing while it sits waiting for collection. */
        cycleStopped: !!r.delivered_at,
        rentalDays,
        hoursInStatus,
        age,
        partsWaiting: r.parts_waiting,
        supplementsOpen: r.supp_open,
        dropAt: drops.get(Number(r.id)) ?? null,
        textsNew: texted.get(Number(r.id)) ?? 0,
        appt: booked.has(Number(r.id)) ? { ...booked.get(Number(r.id)), phone: ctx.caps.viewCustomerContact ? booked.get(Number(r.id)).phone : null, may: mayBook(ctx.caps) } : null,
        amount_cents: r.amount_cents,
        laborHours: Number(r.labor_hours),
        assigned: byRo.get(r.id) ?? {},
        assignedIds: idsByRo.get(r.id) ?? {}
      }, ctx.caps), ctx.caps);
    });

    const statuses = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT s.slot_id, s.label, s.customer_label, s.group_id, s.lane_key, s.kind,
             s.owner_role, s.age_yellow_hours, s.age_red_hours, s.sort_order, s.is_terminal,
        g.label AS group_label, g.sort_order AS group_order
      FROM statuses s JOIN status_groups g ON g.group_id = s.group_id
      WHERE s.visible = 1
      ORDER BY g.sort_order, s.sort_order
    `);

    return {
      files, statuses, caps: ctx.caps, count: files.length,
      /* Drawn above every real lane. It is not in the statuses table, so the
         board is told about it here. */
      totalLossLane: { key: 'total_loss', label: 'Total loss & canceled', number: '00', group: 'lane_total_loss' },
      totalLosses: files.filter(f => (f as { endOfRoad?: boolean }).endOfRoad).length
    };
  });

  /** Booked to drop off, no file yet. Shown above the files. */
  app.get('/api/board/coming', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;
    if (!requireFeature(ctx, 'board', reply)) return;
    if (!ctx.features.has('sched') || !ctx.caps.seesAllRepairOrders) return { items: [] };
    const said = await confirmations(ctx.company!.id, ctx.company!.timezone);
    const dated = (await comingIn(ctx.company!.id, ctx.company!.timezone)).map(i => {
      const c = said.find(s => s.id === i.id);
      return { ...i, confirm: c ? { state: c.state, label: c.label, note: c.note, flagged: c.flagged } : null };
    });
    const items = [...dated, ...(ctx.caps.viewLeads ? await noDateYet(ctx.company!.id) : [])];
    return { items: ctx.caps.viewCustomerContact ? items : items.map(i => ({ ...i, phone: null })) };
  });

  /** KPI strip. Computed server-side so every role sees the same numbers. */
  app.get('/api/board/summary', async (req, reply) => {
    const ctx = requireCompany(req, reply);
    if (!ctx) return;

    const [row] = await tq<RowDataPacket[]>(ctx.company!.id, `
      SELECT
        COUNT(*) AS in_list,
        SUM(r.on_hold = 1) AS on_hold,
        SUM(r.labor_hours) AS labor_hours,
        AVG(GREATEST(DATEDIFF(COALESCE(r.delivered_at, NOW()), r.opened_at) - r.voided_days, 0)) AS avg_days,
        SUM(r.promised_at IS NOT NULL AND r.promised_at < CURDATE()) AS past_target,
        SUM(TIMESTAMPDIFF(HOUR, r.status_since, NOW()) >= 96) AS stalled,
        COALESCE(SUM(r.amount_cents), 0) AS severity_cents
      FROM repair_orders r
      LEFT JOIN statuses s ON s.slot_id = r.status_slot
      WHERE r.close_date IS NULL AND r.closed_at IS NULL AND r.voided_at IS NULL
    `);

    return {
      inList: Number(row.in_list ?? 0),
      onHold: Number(row.on_hold ?? 0),
      laborHours: Number(row.labor_hours ?? 0),
      avgDays: row.avg_days === null ? 0 : Math.round(Number(row.avg_days) * 10) / 10,
      pastTarget: Number(row.past_target ?? 0),
      stalled: Number(row.stalled ?? 0),
      severityCents: ctx.caps.money ? Number(row.severity_cents ?? 0) : null
    };
  });
}
