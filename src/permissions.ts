/**
 * Who can see and do what.
 *
 * Roles are the shop's own now: rows in the tenant `roles` table with a
 * capability row each in `role_caps`. A person can hold several (the owner who
 * also writes estimates, the office manager who also does the books) and what
 * they may do is the UNION of all of them.
 *
 * Two roles are locked structurally and cannot be deleted — 'owner', because the
 * platform, the scheduler and the calendar key off it, and 'technician', because
 * the lane rules hang off trades. Both can still be renamed: `label` belongs to
 * the shop, `role_key` belongs to us.
 *
 * Everything here is a pure function of role rows + capability rows — no
 * database access — so it can be mirrored in the client for hiding controls. The
 * server still checks.
 */

/** The eight roles we ship. A shop may add more; the keys are then arbitrary. */
export type Role = string;

/** Labels for the shipped keys, used before the roles table is readable. */
export const ROLE_LABEL: Record<string, string> = {
  owner: 'Owner',
  accounting: 'Accounting',
  estimator: 'Estimator',
  production_manager: 'Production manager',
  parts_manager: 'Parts manager',
  front_office: 'Front office',
  sales_manager: 'Sales manager',
  salesperson: 'Salesperson',
  technician: 'Technician'
};

export type Lock = 'none' | 'owner' | 'tech';

export interface RoleRow {
  role_key: string;
  label: string;
  rank_order: number;
  locked: Lock;
  own_only: boolean;
  is_custom: boolean;
  note?: string | null;
}

export interface CapRow {
  role_key: string;
  cap_key: string;
  can_see: boolean;
  can_change: boolean;
}

/**
 * The capability list, in the order the permissions screen draws it. `see` and
 * `change` name the Caps fields each column lands in; a capability with no
 * `change` field does not split — its tick is the whole answer.
 */
export interface CapDef {
  key: string;
  label: string;
  section: string;
  see: keyof Caps;
  change?: keyof Caps;
  /** Shown on the screen only when the shop's plan carries this feature. */
  feature?: string;
}

export const CAP_DEFS: CapDef[] = [
  { key: 'ro_totals',     label: 'Repair order totals',        section: 'Money',    see: 'money',            change: 'editMoney' },
  { key: 'parts_money',   label: 'Parts cost and margin',      section: 'Money',    see: 'partsMoney',       change: 'editPartsMoney' },
  { key: 'labour_money',  label: 'Labor hours, paint and PDR', section: 'Money',   see: 'laborMoney',       change: 'editLaborMoney' },
  { key: 'commission',    label: 'Commission',                 section: 'Money',    see: 'commissionMoney' },
  /* Payments are three separate answers, not one: the desk that takes a check
     is not always the desk allowed to change one after the fact. See and add
     are a see/change pair; editing and voiding is its own tick. */
  { key: 'payments',      label: 'Payments on a file',         section: 'Money',    see: 'viewPayments',     change: 'recordPayments' },
  { key: 'payment_edit',  label: 'Edit or void a payment',     section: 'Money',    see: 'editPayments' },

  { key: 'vendor_bills',  label: 'Bills from vendors',         section: 'Money',    see: 'viewBills',        change: 'enterBills' },

  { key: 'sees_all',      label: 'Sees files on the board',    section: 'Files',    see: 'seesRepairOrders' },
  { key: 'cust_contact',  label: "Customer address and contact details", section: 'Files', see: 'viewCustomerContact', change: 'editCustomerContact' },
  { key: 'notes',         label: 'Notes and history on a file', section: 'Files',   see: 'viewNotes',        change: 'addNotes' },
  { key: 'internal_notes', label: 'Internal notes on a file',   section: 'Files',    see: 'viewInternalNotes' },
  { key: 'edit_ro',       label: 'Create and edit repair orders', section: 'Files', see: 'editRepairOrders' },
  { key: 'any_status',    label: 'Move a file to any status',  section: 'Files',    see: 'anyStatus' },
  { key: 'total_loss',    label: 'Mark a total loss',          section: 'Files',    see: 'markTotalLoss' },
  { key: 'void_ro',       label: 'Void a file and bring it back', section: 'Files', see: 'voidRepairOrders' },
  { key: 'close_ro',      label: 'Close a file',               section: 'Files',    see: 'closeRepairOrders' },
  { key: 'unclose',       label: 'Reopen a closed file',       section: 'Files',    see: 'uncloseRepairOrders' },
  /* Returning the car to the customer: the signature, the loaner and the move
     to Picked Up. Given to the transporter, who has no other way to move a file. */
  { key: 'vehicle_return', label: 'Return a vehicle to the customer', section: 'Files', see: 'returnVehicles' },

  /* Hands the phone to a customer to sign the shop's work order, and sends the copy. */
  { key: 'sign_work_order', label: 'Have a customer sign a work order or rental agreement, and check rentals in', section: 'Files', see: 'signWorkOrders' },

  { key: 'wholesale_clients', label: 'Create and edit wholesale accounts', section: 'Clients', see: 'manageWholesaleClients' },

  { key: 'leads',         label: 'Leads',                      section: 'Leads',    see: 'viewLeads',        change: 'manageLeads' },
  { key: 'del_lead',      label: 'Delete a lead',              section: 'Leads',    see: 'deleteLeads' },
  { key: 'win_lead',      label: 'Mark a lead won, and link it to an existing file', section: 'Leads', see: 'winLeads' },
  /* Any number of people. Changes a referral fee after the lead is written,
     decides a total-loss referral, and is the sales managers' group. */
  { key: 'sales_manager', label: 'Sales manager',              section: 'Leads',    see: 'salesManager' },

  { key: 'paperwork',     label: 'Paperwork and PDFs',         section: 'Paperwork', see: 'viewPaperwork',   change: 'uploadPaperwork' },
  { key: 'del_doc',       label: 'Delete a document',          section: 'Paperwork', see: 'deleteDocuments' },
  { key: 'imports',       label: 'Accept an EMS import',       section: 'Paperwork', see: 'acceptImports' },

  { key: 'assign',        label: 'Assign technicians',         section: 'Shop floor', see: 'editAssignments' },
  { key: 'parts',         label: 'Manage parts and ordering',  section: 'Shop floor', see: 'manageParts' },
  { key: 'sublet',        label: 'Manage sublet and vendors',  section: 'Shop floor', see: 'manageSublet' },

  { key: 'reports',       label: 'Reports',                    section: 'Reports and setup', see: 'viewReports', change: 'exportReports' },
  { key: 'money_reports', label: 'Money reports',              section: 'Reports and setup', see: 'viewMoneyReports' },
  { key: 'pay_plans',     label: 'Sales pay plans',            section: 'Reports and setup', see: 'viewPayPlans', change: 'editPayPlans' },
  { key: 'audit',         label: 'Read the audit log',         section: 'Reports and setup', see: 'viewAudit' },
  { key: 'web_forms',     label: 'Set up the website booking form', section: 'Reports and setup', see: 'manageWebForms', change: 'manageWebForms' },
  { key: 'admin',         label: 'Change shop settings',       section: 'Reports and setup', see: 'admin' },
  { key: 'perms',         label: 'Change roles and permissions', section: 'Reports and setup', see: 'managePermissions' }
];

export const CAP_KEYS: string[] = CAP_DEFS.map(c => c.key);

export interface Caps {
  /* money */
  money: boolean;
  editMoney: boolean;
  partsMoney: boolean;
  editPartsMoney: boolean;
  laborMoney: boolean;
  editLaborMoney: boolean;
  commissionMoney: boolean;
  /** See what has been paid on a file, and the balance. */
  viewPayments: boolean;
  /** Record a payment. */
  recordPayments: boolean;
  /** Change or void a payment that has already been recorded. */
  editPayments: boolean;
  /** Bills from vendors, on the Accounting screen: see them. */
  viewBills: boolean;
  /** Enter, mark paid and void a bill. Changes what a file cost the shop. */
  enterBills: boolean;
  /* files */
  seesRepairOrders: boolean;
  /** The notes and history block on a file. Its own tick because it is the one
      part of a file that is a running conversation rather than a field: a shop
      may want the floor reading it, or may not. */
  viewNotes: boolean;
  addNotes: boolean;
  /**
   * Internal notes — the ones typed "# …".
   *
   * Read-only as a capability: there is no separate right to write one, because
   * anybody who can add a note can mark it internal and can always read their
   * own back. What this tick buys is reading everybody else's.
   *
   * Two ways past it, both narrow: the author, and anybody tagged in that one
   * note. A tag is somebody deliberately handing one note to one person, so it
   * carries the note with it — and only that note.
   */
  viewInternalNotes: boolean;
  /** Every file, not only their own. Derived: sees files AND not own-only. */
  seesAllRepairOrders: boolean;
  /** True when every role held is own-only. Narrows leads, files and reports. */
  ownWorkOnly: boolean;
  editRepairOrders: boolean;
  anyStatus: boolean;
  markTotalLoss: boolean;
  voidRepairOrders: boolean;
  closeRepairOrders: boolean;
  uncloseRepairOrders: boolean;
  /** Return a car to its customer: signature, loaner, and the move to Picked Up. */
  returnVehicles: boolean;
  /** Have a customer sign a work order, and send the signed copy. */
  signWorkOrders: boolean;
  /* clients */
  /** Wholesale accounts are billing relationships, so their own tick: a shop can
      let everyone write files while only the office sets up who gets billed. */
  manageWholesaleClients: boolean;
  /* leads */
  viewLeads: boolean;
  manageLeads: boolean;
  deleteLeads: boolean;
  /**
   * Mark a lead won by hand, and point a lead at a file that already exists.
   *
   * Its own tick, and owner-only to start with, because it is the one way to
   * reach `won` without converting — which is the step that writes the file.
   * The case it exists for is real and common: the customer drops the car off,
   * somebody opens a file at the desk, and converting would now write a second
   * file for the same car. A shop ticks this outward to whoever it trusts with
   * its close rate.
   */
  winLeads: boolean;
  salesManager: boolean;
  /* paperwork */
  viewPaperwork: boolean;
  uploadPaperwork: boolean;
  deleteDocuments: boolean;
  acceptImports: boolean;
  /* shop floor */
  editAssignments: boolean;
  manageParts: boolean;
  manageSublet: boolean;
  /* reports and setup */
  viewReports: boolean;
  exportReports: boolean;
  viewMoneyReports: boolean;
  viewPayPlans: boolean;
  editPayPlans: boolean;
  /**
   * The customer's address, city, zip, phone and email, wherever they appear —
   * the board, the file, a lead. Its own tick rather than riding on `sees_all`:
   * a production manager sees every car in the shop and has no reason to know
   * where its owner lives.
   *
   * Enforced by `scrubCustomer`, the same shape as `scrubMoney`. The lead's
   * own creator is allowed past it in the leads route — they typed the address
   * in, so hiding it back from them would make the screen lie.
   */
  viewCustomerContact: boolean;
  editCustomerContact: boolean;
  /** Read the audit log. Its own tick so a manager can have it alone. */
  viewAudit: boolean;
  /**
   * The website booking form: its key, the domains it may run on, the hours
   * the public is shown, the colours and the letters.
   *
   * Owner only to start with, and separate from `admin` on purpose — this is
   * the one settings screen that changes what strangers see on the shop's own
   * website. Answering the queue is deliberately NOT this: confirming a request
   * books a real appointment against a real lead, which is `manageLeads`, and a
   * second tick beside it would only ever be set to the same value.
   */
  manageWebForms: boolean;
  admin: boolean;
  managePermissions: boolean;
}

const CAPS_FIELDS: Array<keyof Caps> = [
  'money', 'editMoney', 'partsMoney', 'editPartsMoney', 'laborMoney', 'editLaborMoney',
  'commissionMoney', 'viewPayments', 'recordPayments', 'editPayments', 'viewBills', 'enterBills', 'seesRepairOrders', 'viewNotes', 'addNotes', 'viewInternalNotes', 'seesAllRepairOrders', 'ownWorkOnly',
  'editRepairOrders', 'anyStatus', 'markTotalLoss', 'voidRepairOrders', 'closeRepairOrders',
  'uncloseRepairOrders', 'returnVehicles', 'signWorkOrders', 'manageWholesaleClients', 'viewLeads', 'manageLeads', 'deleteLeads', 'winLeads', 'salesManager', 'viewPaperwork',
  'uploadPaperwork', 'deleteDocuments', 'acceptImports', 'editAssignments', 'manageParts',
  'manageSublet', 'viewReports', 'exportReports', 'viewMoneyReports', 'viewPayPlans',
  'editPayPlans', 'viewCustomerContact', 'editCustomerContact', 'viewAudit', 'manageWebForms', 'admin', 'managePermissions'
];

export function emptyCaps(): Caps {
  const out = {} as Caps;
  for (const f of CAPS_FIELDS) out[f] = false;
  return out;
}

/**
 * The union of every role held, read off the shop's own rows.
 *
 * `own_only` is per role, so a person who holds one whole-shop role and one
 * own-only role sees the whole shop — the wider role wins, exactly as the
 * capability union does.
 */
export function capsFromRows(roleKeys: string[], roles: RoleRow[], caps: CapRow[]): Caps {
  const out = emptyCaps();
  const held = roles.filter(r => roleKeys.includes(r.role_key));
  if (!held.length) return out;

  const byKey = new Map<string, RoleRow>(held.map(r => [r.role_key, r]));
  let seesWide = false;

  for (const row of caps) {
    if (!byKey.has(row.role_key)) continue;
    const def = CAP_DEFS.find(d => d.key === row.cap_key);
    if (!def) continue;
    if (row.can_see) out[def.see] = true;
    if (row.can_change && def.change) out[def.change] = true;
    /* A role that sees files and is not own-only is what makes the whole board
       visible. Own-only roles still see files — just their own. */
    if (row.cap_key === 'sees_all' && row.can_see && !byKey.get(row.role_key)!.own_only) {
      seesWide = true;
    }
  }

  /* The owner lock is not a row: it is the guarantee that the owner role cannot
     be reduced, enforced here as well as in the endpoint. */
  if (held.some(r => r.locked === 'owner')) {
    for (const f of CAPS_FIELDS) out[f] = true;
    out.ownWorkOnly = false;
    return out;
  }

  out.seesAllRepairOrders = seesWide;
  /* Every role held, not "no wide role sees files": a role that covers the whole
     shop without the files tick must not be narrowed by adding Technician. */
  out.ownWorkOnly = out.seesRepairOrders && held.every(r => r.own_only);
  return out;
}

/* ----------------------------------------------------- pre-migration fallback
 *
 * A shop whose tenant database has not run migration 011 has no roles table.
 * These are the lists the hard-coded version carried, kept so the app runs on
 * either side of the migration. Nothing else should read them.
 */

const LEGACY: Record<string, Array<[string, 0 | 1, 0 | 1]>> = {
  owner: CAP_KEYS.map(k => [k, 1, 1] as [string, 1, 1]),
  accounting: [['ro_totals', 1, 1], ['parts_money', 1, 0], ['labour_money', 1, 0], ['commission', 1, 1],
    ['payments', 1, 1], ['payment_edit', 1, 0], ['vendor_bills', 1, 1],
    ['sees_all', 1, 0], ['close_ro', 1, 1], ['unclose', 1, 1], ['wholesale_clients', 1, 1],
    ['leads', 1, 0], ['paperwork', 1, 1],
    ['reports', 1, 1], ['money_reports', 1, 0], ['pay_plans', 1, 1], ['notes', 1, 1],
    ['internal_notes', 1, 0],
    ['cust_contact', 1, 0]],
  estimator: [['ro_totals', 1, 1], ['parts_money', 1, 1], ['labour_money', 1, 1], ['commission', 1, 0],
    ['payments', 1, 0],
    ['sees_all', 1, 0], ['edit_ro', 1, 1], ['any_status', 1, 1], ['total_loss', 1, 1], ['close_ro', 1, 0],
    ['leads', 1, 1], ['del_lead', 1, 1], ['paperwork', 1, 1], ['del_doc', 1, 1], ['imports', 1, 1],
    ['assign', 1, 1], ['parts', 1, 1], ['sublet', 1, 1], ['reports', 1, 0], ['money_reports', 1, 0],
    ['notes', 1, 1], ['sign_work_order', 1, 0]],
  production_manager: [['labour_money', 1, 0], ['sees_all', 1, 0], ['edit_ro', 1, 1], ['any_status', 1, 1],
    ['total_loss', 1, 0], ['paperwork', 1, 1], ['imports', 1, 1], ['assign', 1, 1], ['parts', 1, 1],
    ['sublet', 1, 1], ['reports', 1, 0], ['notes', 1, 1]],
  parts_manager: [['parts_money', 1, 1], ['sees_all', 1, 0], ['paperwork', 1, 0], ['parts', 1, 1],
    ['sublet', 1, 1], ['notes', 1, 1]],
  front_office: [['ro_totals', 1, 0], ['payments', 1, 1], ['sees_all', 1, 0], ['edit_ro', 1, 1], ['any_status', 1, 1],
    ['close_ro', 1, 1], ['leads', 1, 1], ['del_lead', 1, 0], ['paperwork', 1, 1], ['notes', 1, 1],
    ['cust_contact', 1, 1], ['vehicle_return', 1, 0], ['sign_work_order', 1, 0]],
  salesperson: [['sees_all', 1, 0], ['leads', 1, 1], ['paperwork', 1, 0], ['notes', 1, 1], ['sign_work_order', 1, 0]],
  /* Moves vehicles. The board, the schedule, leads read-only, and the customer
     details — which is the whole reason the role exists. No money capability
     and no hours: absence is how that is said here. */
  transporter: [['sees_all', 1, 0], ['leads', 1, 0], ['cust_contact', 1, 0], ['notes', 1, 1], ['vehicle_return', 1, 0]],
  technician: [['sees_all', 1, 0], ['labour_money', 1, 0], ['notes', 1, 1]]
};

const LEGACY_RANK: Record<string, number> = {
  owner: 10, accounting: 20, estimator: 30, production_manager: 40,
  parts_manager: 50, front_office: 60, salesperson: 70, technician: 80
};

export function legacyRoleRows(opts: { techSeesOwnOnly: boolean }): RoleRow[] {
  return Object.keys(LEGACY).map(key => ({
    role_key: key,
    label: ROLE_LABEL[key] ?? key,
    rank_order: LEGACY_RANK[key] ?? 100,
    locked: key === 'owner' ? 'owner' : key === 'technician' ? 'tech' : 'none',
    own_only: key === 'salesperson' ? true : key === 'technician' ? opts.techSeesOwnOnly : false,
    is_custom: false
  }));
}

export function legacyCapRows(): CapRow[] {
  const out: CapRow[] = [];
  for (const [role, rows] of Object.entries(LEGACY)) {
    for (const [cap, see, change] of rows) {
      out.push({ role_key: role, cap_key: cap, can_see: !!see, can_change: !!change });
    }
  }
  return out;
}

export function capsForRoles(roles: string[], opts: { techSeesOwnOnly: boolean }): Caps {
  return capsFromRows(roles, legacyRoleRows(opts), legacyCapRows());
}

export function capsFor(role: string, opts: { techSeesOwnOnly: boolean }): Caps {
  return capsForRoles([role], opts);
}

/* --------------------------------------------------------------- rank, order */

/**
 * The primary role: the lowest rank number held, ties broken by label. It is
 * what a person is called on screen and who notifications treat them as. It
 * never decides what they may do — that is always the union.
 */
export function primaryRoleOf(roleKeys: string[], roles: RoleRow[]): RoleRow | null {
  const held = roles.filter(r => roleKeys.includes(r.role_key));
  if (!held.length) return null;
  return held.slice().sort(byRank)[0];
}

export function byRank(a: RoleRow, b: RoleRow): number {
  if (a.rank_order !== b.rank_order) return a.rank_order - b.rank_order;
  return a.label.localeCompare(b.label);
}

/** Roles in rank order. */
export function sortRoleRows(roles: RoleRow[]): RoleRow[] {
  return roles.slice().sort(byRank);
}

/** Legacy: rank order over the shipped keys, for code that has only keys. */
export const ROLE_RANK: string[] = Object.keys(LEGACY_RANK)
  .sort((a, b) => LEGACY_RANK[a] - LEGACY_RANK[b]);

export function primaryRole(roles: string[]): string | null {
  const ranked = roles.slice().sort((a, b) => (LEGACY_RANK[a] ?? 100) - (LEGACY_RANK[b] ?? 100));
  return ranked[0] ?? null;
}

export function sortRoles(roles: string[]): string[] {
  const seen = new Set(roles);
  const known = ROLE_RANK.filter(r => seen.has(r));
  const custom = roles.filter(r => !ROLE_RANK.includes(r)).sort();
  return [...known, ...custom];
}

/* ------------------------------------------------------------------- trades */

/** Technicians only move files within the lanes their trades own. */
export const POSITION_OWNS: Record<string, string[]> = {
  pdr: ['pdr'],
  body: ['body'],
  paint: ['prep', 'paint', 'buff'],
  ri: ['reassembly'],
  detail: ['detail']
};

/** Every lane a person's trades own, across all of them. */
export function lanesFor(positionKeys: string[]): string[] {
  const out = new Set<string>();
  for (const p of positionKeys) for (const l of POSITION_OWNS[p] ?? []) out.add(l);
  return [...out];
}

/**
 * May this person move a file into this lane? Anyone with `anyStatus` may move
 * anything; anyone else is held to the lanes their trades own.
 */
export function mayMoveTo(caps: Caps, positionKeys: string[] | string | null, laneKey: string | null): boolean {
  if (caps.anyStatus) return true;
  if (!laneKey || !positionKeys) return false;
  const trades = Array.isArray(positionKeys) ? positionKeys : [positionKeys];
  return lanesFor(trades).includes(laneKey);
}

/**
 * A car nobody can start. PDR alone is a complete file — a hail car pulled by
 * one tech needs nobody else. Once body or paint is on it the car is a collision
 * repair and wants both trades: body and PDR still needs a painter, PDR and
 * paint still needs a body tech.
 */
export function needsTech(assigned: Record<string, unknown>): boolean {
  const has = (k: string): boolean => !!assigned[k];
  if (!['pdr', 'body', 'paint', 'ri'].some(has)) return true;
  if (!has('body') && !has('paint')) return false;
  return !has('body') || !has('paint');
}

/**
 * Strip money columns from an object before it leaves the server. Labour hours
 * and the paint and PDR figures are their own capability now, so a technician
 * keeps them while the dollar columns go.
 */
export function scrubMoney<T extends Record<string, unknown>>(row: T, caps: Caps): T {
  if (caps.money) return row;
  const out = { ...row } as Record<string, unknown>;
  const keepLabor = caps.laborMoney;
  const keepParts = caps.partsMoney;
  for (const k of Object.keys(out)) {
    if (keepLabor && /^labor_hours$|^labour_hours$|hours$/i.test(k)) continue;
    if (keepParts && /^parts_/i.test(k)) continue;
    if (/_cents$|^amount|^deductible|commission|^rate$/i.test(k)) delete out[k];
  }
  return out as T;
}

/**
 * Strip the customer's contact details before the row leaves the server.
 *
 * Same shape and the same reason as `scrubMoney`: the enforcement lives on the
 * server, so a screen that forgets to hide a field, or somebody reading the
 * network tab, still gets nothing. Hiding it in the browser only would mean the
 * data was sent and then politely not drawn.
 *
 * What goes: address, city, state, zip, phone and email — on the customer, not
 * on the shop or the insurer. An adjuster's phone number is not a customer's
 * personal detail and a transporter has no use for it either, but it is
 * governed by `paperwork` and the insurance block rather than by this.
 *
 * The NAME stays. A board row or a lead with no name is unusable, and a name on
 * its own is not the thing being protected — where somebody lives is.
 */
export function scrubCustomer<T extends Record<string, unknown>>(row: T, caps: Caps): T {
  if (caps.viewCustomerContact) return row;
  const out = { ...row } as Record<string, unknown>;
  for (const k of Object.keys(out)) {
    /* Customer-scoped contact fields, in every spelling the queries use:
       `address`/`customer_addr`/`cust_address`, `city`, `state`, `zip`,
       `phone`/`phone2`/`customer_phone`, `email`/`customer_email`.
       Deliberately anchored so `insurer_phone`, `adjuster_phone` and
       `adjuster_email` are untouched. */
    if (/^(customer_|cust_)?(address|addr|city|zip|postcode)$/i.test(k)) delete out[k];
    /* `addr_state` and `customer_state`, never a bare `state`: on a lead that
       is the status enum, and stripping it would blank every lead's state for
       anyone without this capability. */
    if (/^(addr_state|customer_state|cust_state)$/i.test(k)) delete out[k];
    if (/^(customer_|cust_)?(phone|phone2|mobile)$/i.test(k)) delete out[k];
    if (/^(customer_|cust_)?email$/i.test(k)) delete out[k];
  }
  return out as T;
}

/* ------------------------------------------------------ who may read a list
 *
 * Not ticks of their own: each is what a screen already needs, worked out from
 * the ticks the shop has set. The server asks these because a hidden menu item
 * does not stop a request.
 */

export const mayReadClients = (c: Caps): boolean =>
  c.seesAllRepairOrders || c.editRepairOrders || c.viewLeads || c.manageWholesaleClients || c.viewCustomerContact || c.admin;

export const mayReadLeads = (c: Caps): boolean => c.viewLeads || c.manageLeads || c.salesManager || c.admin;

export const mayReadParts = (c: Caps): boolean => c.seesAllRepairOrders || c.manageParts || c.manageSublet || c.admin;

/** Booking, moving and canceling on the schedule. */
export const mayBook = (c: Caps): boolean =>
  c.editRepairOrders || c.manageLeads || c.manageSublet || c.manageParts || c.viewCustomerContact || c.admin;
