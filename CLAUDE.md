# Easy Shop — project notes

## Version

The build is at **a0.8.58**. Format is `a<major>.<minor>.<patch>` — `a` for alpha.
Use this in delivery notes and anywhere a version is shown **inside the CRM**.
The public marketing pages (`Landing Page.dc.html`, `About.dc.html`,
`SMS Terms.dc.html`, `Privacy Policy.dc.html`) carry **no build version** —
decided 15 Sep 2026.

## Schema drift

`db/tenant.sql` creates a new shop's database; the numbered migrations are then
replayed over it. The two drift, and that is expected — but two rules follow:

- **Write new tenant migrations one `ADD COLUMN` per statement.** A multi-clause
  `ALTER TABLE` is atomic, so one already-present column discards its siblings.
  That is what broke shop creation on 15 Sep 2026 (`documents.thumb_key`).
  `src/db/alter.ts` now recovers from it per clause, but do not rely on that.
- **`npm run schema-audit`** diffs every shop database against `tenant.sql` and
  `-- --go` adds what is missing. `npm run migrate` cannot fix this class: a
  shop provisioned from a drifted base is recorded at the latest version while
  missing a column. Run the audit after any provisioning change.
- **Any migration that seeds ROWS must use `ON DUPLICATE KEY UPDATE` or
  `INSERT IGNORE`.** Provisioning replays migrations and then seeds the
  shop-type template over the top, so a migration that seeded data with a plain
  INSERT collides with the template — that is what broke shop creation a second
  time on 15 Sep 2026 (the `sublet` lane). The seed now upserts and the template
  wins. Test a provision of all three shop types after touching either side.

## Web funnels

Built 17 Sep 2026. A booking form the shop pastes into its **own** website
(`web/f.js`), feeding Leads and the scheduler. Not the Zapier/Meta work — those
are queued separately and must not be waited on.

- **The public key is public.** It sits in HTML anybody can read and authorises
  nothing. `funnel_domains` — the per-shop Origin allowlist — is the actual
  gate. Never add anything that trusts the key alone.
- **`/api/f/*` is exempt from the CSRF origin check** in
  `src/middleware/security.ts`, because a foreign Origin is the point. It is
  safe only because those routes have a stricter check of their own and read no
  cookie. A request with **no Origin is refused** there — the opposite of the
  app's rule, deliberately.
- **`funnel_hours` narrows, never widens.** Every window is an intersection
  with the shop's real hours, clamped at read time, so changing shop hours can
  never leave the public being offered more than the shop is open.
- **A held drop-off owns a real `appointments` row** from submission. That is
  what makes it count against the day limit and what makes declining or lapsing
  release it. Do not reimplement holds as a separate capacity notion.
- **Public and desk share one day limit**, which is why `notice_hours` exists.
- An **unsubscribed address is carried, not refused** — check-in's rule. The
  form then promises a call rather than an email, and never says why.
- **Both accent and ink are the owner's**, warn-and-allow on contrast. The
  acceptance is an `audit_log` row and is mentioned nowhere else — no banner,
  nothing on the form, nothing to the customer.
- `f.js` must keep surviving WordPress and HighLevel: moved script tag, missing
  target at run time, double include, late injection, one global only.

## Rental agreements

Built 31 Dec 2026, a0.8.55. `src/lib/rental.ts`, `src/routes/rentals.ts`, `web/rental.html`, `web/rental-sign.html`.

- **No full card number and no CVV, anywhere.** Chris's decision. The card is run on the card machine and the
  agreement keeps the kind, name, last 4, expiration and ZIP. Do not add a field for either.
- **A car is out while a `rentals` row on it has no `back_on`.** One car, one open row, checked under a lock.
- **The agreement is its own record, not a lead or file document.** It holds a license number, so only people who
  can have one signed can open it. It is found on the file through the lead.
- **Cars and agreements stay at the location that owns the car** when a file or lead is moved.
- `sign.html` and `rental-sign.html` share `sign.css` and `sign-kit.js`. Both are held to WCAG 2.1 AA.

## TCPA consent

Built 17 Sep 2026, the day after the booking form, because the form was
collecting phone numbers against no disclosure. `consents` is the record;
`lib/consent.ts:mayContact` is the only gate.

- **Two kinds and they are not interchangeable.** `marketing` is the ticked
  box — express, revocable, and **never required**, because TCPA does not let
  consent be a condition of the sale and the shop's own wording says so.
  `transactional` is implied by booking and covers **that car until it is
  delivered**, nothing more. Do not widen it.
- **`wording_shown` is copied onto every row, never referenced.** The shop
  rewords the disclosure over time; a reference would follow the edit and make
  the record describe something the customer never saw.
- **The wording is read server-side.** Never trust a disclosure posted in the
  request body. The browser is trusted only for whether the box was ticked.
- **A decline is recorded.** "Asked and said no" is not "never asked".
- **Rows are never deleted or edited** — revoking sets `revoked_at`.
- **STOP and unsubscribe revoke consent**, through `suppress()`. One record,
  both directions.
- **Consent and suppression are different questions** and both must pass.
- **The booking form will not switch on** until the shop's wording saves, which
  checks loosely for STOP, HELP, rates and not-a-condition. Not overridable.
- **The desk gets a mark, not a block.** SMS is unbuilt; this is what it will
  inherit.
- **The shop is the responsible party off the web form.** Decided 18 Sep 2026.
  Twilio campaigns are registered on the shop's own information, wording and
  privacy/TOS, so a shop that contacts somebody it should not have is answering
  for that itself. We do not chase consent capture into check-in, counter leads,
  the sales app or EMS imports — that is deliberately closed, not a gap.
- **What we do add instead**: a *text message updates* toggle, **shop-side only**,
  in all three places a car gets written — check-in (the desk's side of it, not
  the customer's page), the sales app, and a **new RO off the desktop board**.
  It is the shop confirming the customer agreed, never a box the customer ticks.
  Turning it on writes an ordinary `consents` row the same way the web form
  does; only `captured_by` differs by screen. Every message sent under it
  carries a short STOP line, and STOP revokes through `suppress()` like
  everywhere else. Mocked in `Text Updates Consent.dc.html`.

- **Consent given on a lead covers no file until the lead is on one.**
  `consents.lead_id` holds it; `consentToFile` moves it on a conversion or a
  link. Anything new that puts a lead on a file has to call it.

## Internal notes

Built 18 Sep 2026, on top of tagging. A note whose first two characters are
`#` and a **space** is internal (`ro_notes.internal`). Detected server-side in
`POST /api/ro/:id/notes` and in the note that rides along with a status change —
both, or the flag would mean two things in two boxes.

- **The space is load-bearing.** `# call the owner` is internal; `#1204 came in`
  is an RO number and an ordinary note. Do not loosen this to a bare `#`.
- **The hash stays in the stored text.** It is how the note reads as internal to
  the people who can see it, and the drawer draws those with a dashed edge.
- **Who can read one: the `internal_notes` capability, the author, or anybody
  tagged in that one note.** The tag is the grant, and it grants that note only
  — there is no wider "shared with" notion and none should be added.
- **Everybody else is shown nothing at all.** No placeholder, no count, no gap.
  The rows never leave the server. A greyed "1 hidden note" line tells the floor
  exactly what it was not meant to know.
- **A tag on an internal note is in-app only** (`notify({appOnly})`). An email
  would put restricted text in an inbox, outside every check that restricted it.
- Writing one still clears your own red mark — writing is answering, whatever
  the note's audience.
- Seeded to owner, accounting, and roles already holding `admin` or `perms`.
  Deliberately **not** estimator or front office: the shop ticks it outward
  itself.

**Note export** is `GET /api/ro/:id/notes.txt` — one file, oldest first, plain
text in the browser to select and copy. **Internal notes are never in it**,
whoever exports and whatever they can read on screen: a flat block of text gets
forwarded and nothing about it can enforce who reads it next. It does not say
how many were withheld, for the same reason there is no placeholder. Every
export writes an `audit_log` row through `audit` (not `auditRead`, which folds
repeats within the hour — right for opening a screen, wrong for taking a copy).

## Tags, messages and texts across locations

Tags 29 Dec 2026, a0.8.42; every message and customer texts 30 Dec 2026, a0.8.43 (`lib/places.ts`,
`lib/mentions.ts`, `routes/notifications.ts`, `routes/texts.ts`, `web/tags.js`).

- **They follow the person across the locations of one account.** The inbox reads their own messages from
  each location where they have an active membership (`placesFor`). Nothing is copied: read and delete
  happen in the shop it came from.
- **Customer texts are held to what the person may do at that location** (`accessAt`): texting on there,
  the customer contact permission there, and only their own cars if that is their role there.
- **Clicking a message opens the file.** A message with no file on it looks for one by phone number when
  it is listed (`linkReplies`, `find`). A lead that became a file opens the file.
- **A message or text from another location has the id `<shop>-<id>`.** Do not turn an inbox id into a number.
- **A link to a car or lead that may be opened from another shop needs `&shop=`**, because ids repeat
  between shops. `shell.js` switches first and only then loads the page.
- **Both note boxes on the board post to `/status`, not `/notes`.** Whatever a note does must be in both.
- **A tag on a lead is a message only.** `ro_mentions` is for cars.

## Tech flags and the pay week

Rebuilt 30 Sep 2026 (migration 035). **The flag date is the only thing that
decides which payroll week a flag pays on** — not Vehicle Ready, not Picked Up,
not the close. The flag modal takes a date (today by default, never the future)
so old files can be put right; flagging works on closed files too and
re-settles their profit.

- **Payroll reads `ro_flag_entries`, not `ro_labour`.** `ro_labour` is the figure
  a trade stands at; the entries are each change to it, dated. A week pays the
  sum of the entries whose `counts_at` falls in it. All of it goes through
  `lib/flags.ts:syncFlagLedger`.
- **Partial flag** is a per-trade checkbox. It pays what is entered now; flagging
  the rest later (or closing) pays only the difference, on that week.
- **A re-save never moves a flag.** A row keeps its date unless its figure
  changes or a different date is given. Re-stamping every row on save is what
  used to drag last week's flags into this week.
- **A typed date in a paid week is refused**; an automatic one (close, or today
  after the week was paid) rolls to the next open week. Paid weeks are never
  rewritten.
- The migration backfilled paid runs and open flags. It **does not claw back**
  a trade that was paid more than it now stands at — that is left for a person.

## Shop hours and closures

Built 15 Sep 2026. `shop_hours` is the ordinary week (one row per weekday, 0 =
Sunday); `shop_closures` is the dated exception list, where `kind = 'hours'`
is a half day. All of it goes through `src/lib/shophours.ts` — do not compute
working time in SQL, because elapsed working hours means walking the days and
summing each open window, and a `TIMESTAMPDIFF` cannot do it.

- **Holiday dates are computed** (`src/lib/holidays.ts`), never stored. What is
  stored is which holidays a shop observes, keyed by name so it survives into
  next year.
- **`source` separates holiday rows from manual ones.** Un-ticking a holiday
  must never delete a date somebody typed themselves.
- Everything is in the **shop's** timezone, off the company record.
- The scheduler warns-and-overrides on a time outside hours rather than
  refusing outright, and records the override on the appointment.

## Mail

Resend, over HTTPS. **`RESEND_API_KEY` must be in `/srv/easyshop/.env`** — it
was missing until 16 Sep 2026 and nothing had ever sent, because the key was
never documented in `.env.example`. The server now logs `MAIL IS OFF` at boot
when it is absent; do not remove that. `MAIL_FROM` must be on a Resend-verified
domain. `DEMO_TO` is where the marketing site's demo requests land and is
deliberately not `MAIL_REPLY_TO`.

## Text messaging

Built 1 Oct 2026, a0.7.3. **Each shop's own Twilio account** (`company_sms` in
master), set in platform admin. The Auth Token is sealed under
`CREDENTIALS_KEY` and never sent back to a screen — do not add a "show token".
`lib/sms.ts:sendSms` is the only way a text leaves, and it runs feature,
verified account, suppression and `mayContact`, in that order; do not add a
second sender. Twilio's webhooks are authorised by signature alone, against
that shop's token — never accept one unsigned. Purpose `requested` skips `mayContact`
only: one text the customer asked for on the shop's screen a moment ago (the Google
review link). Do not use it for anything the customer did not tap for.

- **Status texts bind to slot ids and lane keys** (`lib/sms-status.ts`), never
  labels. Once per file per update; a refused send counts. Quiet when the
  shop's texting is off — do not log refusals for a shop without SMS.
- **The wording is the shop's** (`sms_templates`). The STOP line is appended by
  the sender and refused in the editor. Seeds are INSERT IGNORE.
- **A reply goes to the file**, then to the people in `sms_reply_routing`, and
  only them (`notify({ onlyDirect })`). File owner = the estimator on the file,
  else whoever opened it.
- **Locations that send from one number share its replies** (`sharingNumber`, `shopForReply`). Twilio hands
  them all to one location; the reply is filed at the one that texted that customer last.
- **A reply is filed on the file our last text to that number was about** (`fileForNumber`), so it is under the
  text it answers. If the location texted knows nothing of the customer, it goes to the location with their
  open file (`homeForReply`).
- STOP and START are kept at every location on that number, and only those.
- **A car with no file yet passes `scope`** (the lead, its appointments) to `sendSms` and `mayContact`. Without it, consent
  given for one car would cover another.
- **Phone numbers are ten digits** in `consents`, `suppressions` and
  `sms_messages`. Both `normalise()`s drop a leading 1.

## Accounting

Built 28 Dec 2026, a0.8.38 (`lib/accounting.ts`, `routes/accounting.ts`, `web/accounting.js`,
tenant 063). Vendor bills and payments, typed or imported, for the main shop and its locations.

- **It reads and writes more than one shop database at run time**, which nothing else does except
  a granted report, a person's own messages and texts, and replies to a shared number. `placesOf` decides: the person's own permissions at each location, all cars
  included. Never trust a location id from the request, and never let a grant open this screen.
- **A bill line names the parts or sublet it pays for** (`bill_line_id`). Those lines stop counting
  and the bill's amount counts instead. `parts_cost_cents` and `sublet_cost_cents` are worked out
  only in `lib/filecosts.ts`. Adding a bill without that would count a part twice, because a part
  with no cost counts at its list price.
- **Anything that changes a bill calls `settleCosts`**, which also re-settles sales pay, and the
  profit on a closed file.
- **Nothing saves while any row has a problem.** Each location is then one transaction.
  `accounting_batches` holds the key of each press of Save, so a second press saves nothing twice.
- **A bill is voided, never deleted or edited.** Its number can then be used again.
- **Marking a bill paid is a record.** It sends no money.
- `vendor_bills` goes to the owner and accounting. Parts reports and the parts screen use the
  part's own cost and do not read bills.

## Replies that never reached us

Built 28 Dec 2026, a0.8.38 (`lib/sms-check.ts`). Platform admin, on the shop's texting section.

- **A Messaging Service decides where replies go**, over the number, unless it defers to the
  number's webhook. A service with no address does not keep replies at all: they cannot be recovered.
- **Setting the address sends back the one the person was shown** and is refused if it changed.
- **Imported replies keep the time they were sent**, so a newer id is not a newer text. Order
  `sms_messages` by `created_at`.
- **Only each number's last STOP or START is obeyed**, and STOP is written first.

## Locations and tax

Built 1 Oct 2026, a0.8.0. A location is a company with `group_id`; the group
holds the parent, the combined-reports grants and nothing else. **Nothing is
read across databases at run time except a granted report, the Accounting screen, a person's own messages and texts, and replies to a shared number**.
A report or Accounting read is audited in the shop that was read. A new location gets *copies* of the parent's
roles, permissions, routing and settings at creation and owns them afterwards —
do not add syncing. Seats are per location; a grant takes none.
A shop that already exists is joined from platform admin (`joinGroup`), which
writes the link only — never run `cloneSetup` on it, that wipes its roles.
People go from any shop in the group to any other (`bringFromAnywhere`), by
somebody who is an admin at the shop being joined. The directory is for admins.
Sales tax is per shop: rate plus what it applies to (`lib/tax.ts`). Texas is
parts and materials, not labor. Every reader of tax goes through `taxOn`.

## Copying one shop into another

Built 19 Dec 2026, a0.8.14 (`lib/shop-import.ts`, tenant 050, master 014).
Platform admin only. Both shops already exist. The source stays open and its
records are only read; the target keeps its own setup and gains the records.

- **One transaction, totals compared before it commits.** Never split it up: a
  half-copied shop cannot be told apart from a whole one.
- **`shop_import_map` is the only record of old id to new id.** Every link is
  worked out from it, and it is what makes a second run bring only new records.
- **A new tenant table, or a new column pointing at another record, must be
  added to `plans()` or to `LEFT`.** The check refuses to run until it is.
- **Rows are written straight to the tables, never through the app's own
  create routes**, because those send texts and notifications.
- **A second run does not update files already copied.** It names the ones that
  changed at the source. Do not make it sync.
- Both shops hold the same history afterwards, so a report that adds locations
  together must leave one of them out.

## Moving records between locations

Built 22 Dec 2026, a0.8.26 (`lib/transfer.ts`, `routes/transfer.ts`, `web/transfer.js`, tenant 057,
master 016). An owner of both locations moves or copies a file, a client or a lead.

- **It is `copyRecords` in `lib/shop-import.ts` with a `Selection`**, the same code as the
  whole-shop copy. A new tenant table that hangs off no parent also needs a line in `picks()`,
  or a move leaves it behind.
- **A move leaves a voided record with `moved_to_company_id` set.** Nothing on it changes there:
  the hook in `routes/transfer.ts` refuses every write. Test that column, not the void reason.
- **`reconcile` returns at once on a moved file.** Without that it takes back commission the
  first shop already paid.
- **Pay already paid stays with the shop that paid it.** Unpaid sales pay and flags go to the new
  shop. `ro_flag_entries.paid_elsewhere` marks a flag the new shop must never pay.
- **A copy leaves unpaid pay owed at both.** Chris chose that; the window says so.
- **Nobody blocks a move by not working there.** Their name, work and pay go; access does not.
- **Nothing is sent to the customer.**

## Leads from the schedule

Built 22 Dec 2026, a0.8.26. Booking an estimate, drop off, appraiser or pick up for somebody with
no file and no lead creates a lead at Appointment set (`RAISES_LEAD` in `routes/scheduler.ts`).
A return or a sublet does not: that car is already here.

- **The lead form and the schedule share `leadIntake`** in `lib/leadops.ts` for the lane, the rep
  and the referrer. Do not give either its own rules.
- **A phone number with exactly one open lead joins it** instead of making a second one.
- **A name changed on a lead changes everywhere** (a0.8.51, `lib/leadname.ts`): the client on its file, so every file of that
  client, all their appointments, the website request and an unsigned work order. Anything new that keeps a copy of a customer's
  name goes in `renameEverywhere`. A wholesale or insurance account is never renamed, and a signed work order never changes.
- **Converting a lead puts its appointments on the new file.**
- **A drop is counted by Date in (`opened_at`)**, which arriving from Drop-off Scheduled stamps and the desk can edit. The
  Drops report leaves out cars still at that status, and its days are the shop's days. Its pay week uses the Payroll
  screen's close day and cutoff (`payrollSettings`), in shop time; do not give it a setting of its own.

## Appointment confirmations

Built 30 Dec 2026, a0.8.46 (`lib/confirm.ts`, `routes/appt-texts.ts`, `web/appt.js`, tenant 066). Drop offs, pick ups,
vehicle returns and estimates. The customer is told when one is booked, moved or cancelled, and asked to confirm 24 hours before.

- **`tellCustomer` is the only thing that messages about an appointment**, and it can be called any number of times:
  `told_for` and `asked_for` hold the time that was said. Anything new that books, moves or cancels calls `tellSoon`.
- **Booking a new one to replace an old one calls `carryOver`** before the old is cancelled, so the customer hears one thing.
- **Nothing is ever cancelled automatically.** Chris's decision: it is flagged and somebody calls.
- **Flagged from 8 hours before**, or at once when they ask for another time. `confirmations` is the one list behind every screen.
- **Emailed is not reached.** It still reads Call to confirm until they press Confirm or staff mark it.
- **8 AM to 8 PM, shop time.** What falls due at night goes in the morning, from the sweep every five minutes.
- **C and R count any time.** Yes, no and ok count only when our last text was about the appointment. The line that asks is
  added by the code (`ASK_LINE`) and refused in the editor.
- **Opening the emailed link changes nothing**, because mail scanners open links. It is signed for the time it was sent about.
- **A held website drop-off is not an appointment yet**, so it is not messaged. Wholesale and insurance clients never are.
- **`remind_1d = 0` turns one appointment off.** A copy between shops sets it, or both shops would ask.

## Work order photos on a lead

Built 22 Dec 2026, a0.8.28 (`web/lead-photos.js`, `lib/leaddocs.ts`, tenant 058). Added on the
new lead form, on the lead, or as the contract photo in the sales app.

- **They go onto the repair order** when the lead is converted, linked or won onto a file.
  Anything new that puts a lead on a file has to call `leadPhotosToFile`, as with `consentToFile`.
- **The file gets its own copy of the bytes.** Deleting a document deletes it from disk, so the
  two must never share a key. `lead_documents.ro_document_id` stops a photo being filed twice.
- **Unlinking takes them back off the file.** Removing one from the lead does not.
- Filed as `work_order`, which is not a financial document.

## Sending photos

Rebuilt 28 Dec 2026, a0.8.37 (`web/photos.js`, `lib/uploads.ts`), because an iPhone could not
send more than one or two at a time.

- **One picture is opened at a time and one file goes per request**, through `Photos.send`.
  Do not go back to one request for the batch: a dropped signal then loses every photo.
- **A form makes its record first and sends the photos after** (check-in, the sales app, a new
  lead), so a lost photo never costs the record. What failed stays on screen to send again.
- **`up` in the address names one photo, `batch` one selection.** The first stops a resent photo
  being filed twice, the second keeps one note per selection. Both are held in memory.
- **No `capture` on a photo input.** On an iPhone it opens the camera for a single picture.
- **Pass `req.raw` to `writeStream`.** Without it a cut-off upload never ends.

## Added statuses

Built 2 Oct 2026, a0.8.1 (`lib/statuses.ts`, tenant 038). Admin adds from the
shop; platform support adds for **one shop only**.

- **Hidden, never deleted** — added or built-in. A file's history points at the slot.
- **Slot ids are made once**: `lane.<key>.x.<slug>` in a lane, `x.<slug>` elsewhere.
  Keep the `lane.<key>.` prefix — `laneKeyForSlot` reads it.
- **Its text is off until the shop switches it on**, because of the 4–8 a vehicle
  in the SMS terms. Bound by `sms_templates.slot_id`, not `SLOT_TRIGGER`.
- **Copied to a location only at the time it is added**, only where the person is
  an admin there. No syncing afterwards — same rule as locations.

## External invoices

Built 2 Oct 2026, a0.8.2 (`lib/extinvoices.ts`, master 012, tenant 039). Reads a
shop's own invoicing tool database hourly for generated / sent / paid.

- **Read-only, always.** Never add a write to that database — it is the shop's
  live invoicing system, hosted elsewhere.
- **One shop per connection**, its own company id in the tool. Locations get their
  own; nothing is read across the group.
- **Feature `extinv` is off by default** and switched on per shop by platform. The
  owner may set the connection once it is on.
- A manual tie (`match_how = 'manual'`) is never moved by a later read.

## Sign-ins and access

Built 21 Dec 2026, a0.8.17, after a security audit.

- **A person has one login across every shop.** A shop's admin may set a password,
  code or email only when `lib/people-guard.ts:loginProblem` returns null: never a
  platform admin, never somebody who also works at a shop the admin does not run,
  never somebody whose sign-in existed before this shop added them
  (`staff.own_login = 0`). Everybody else gets a reset link. Any new route that
  changes a login has to call it.
- **Only an owner makes, changes or removes an owner**, and nobody gives a role a
  permission they do not hold (`exceeds` in `routes/roles.ts`).
- **A locked account answers the same as a wrong password.** Do not add a separate
  message: it tells somebody guessing when they are right.
- **A second role or a trade only ever adds access.** Permissions are the union of every
  role held. Test an owner with `isOwnerHere`, never `ctx.role`, which is only the top-ranked
  one. The board opens on a person's own cars only when Technician is their only role.
- **Hiding a menu item is not access control.** A list route checks a `may…` helper
  in `permissions.ts`; anything on one file checks `mayTouch`.
- **Uploads go through `extAllowed` and come back through `serveAs`.** Never serve
  `mime_type`: it is whatever the sender claimed.
- **Packages install with `npm ci`** from the committed `package-lock.json`.

## Sales pay costs

- **A paid commission keeps the percentage, costs and trigger it was paid on**
  (`planOnFile`, `commission_lines.cost_keys`), since a0.8.20. Changing a plan moves
  unpaid jobs only. A supplement or a late flag still moves a paid job, on those terms.
- **"Commission payable" off stops the commission and the override**, unless already paid.
  The drop fee and the total-loss amount are not commissions and still pay.
- **Body, R&I, PDR, paint and detail tech labor can come out**, read from `ro_labour` rows that are
  flagged. Anything that writes labor has to call `reconcile` afterwards.

## Two salespeople

Built 30 Dec 2026, a0.8.45 (`lib/splits.ts`). Salesperson 1 is `leads.owner_user_id` and the file's `sales`
assignment. 2 and 3 and the shares are columns beside them.

- **The drop fee is divided equally** (a0.8.50, Chris's decision), whatever the commission percentages: each gets a half or
  a third of the fee in their OWN plan. No fee in a plan means none for that person. The Drops report counts the car the same way.
- **On a drop line `rate_pct` is the part paid**; 0 means a whole fee from before a0.8.50. One of those, once paid, stays,
  and nobody else on that file gets a fee. `npm run drop-split` brings the unpaid ones into line.
- **Once a lead has a file, the file's salespeople are the true ones.** Leads show them through `leadSales`; a
  change made on the lead is written to the file by `salesToFile`, then `reconcile`. Never copy the board's back.
- **Changing them on a lead with a file needs what the board needs**: assign people and see commission, and nothing paid.
- **A lead with two goes onto the file even if salesperson 1 has no pay plan.** The owner and accounting are told.
  A lead with one and no pay plan leaves the file blank, as before.
- **The board carries them as `assigned.sales2` and `sales3`**, for the filter and the initials. They do not give a
  technician access to the car.

## Shop fee

- **A percentage of the approved total, kept off the top** before every commission and
  override, flat plans included. Not a charge to the customer and not a cost in the profit.
- `shop_settings.shop_fee_pct` is the shop's. `repair_orders.shop_fee_on` is the job's.
  `repair_orders.shop_fee_pct` is NULL while open and stamped at the close, so a later
  change never moves a closed job. A paid line keeps the fee it was paid on.
- Only through `/api/pay/shop-fee`; the general settings route refuses it.

## Vehicle return

Built 21 Dec 2026, a0.8.25 (`routes/returns.ts`, `web/return.html`, tenant 056). The
transporter returns the car; the customer answers three questions and signs on the phone.

- **The survey is the owner's only** (`isOwnerHere`, through `lib/survey.ts`). It is not on
  the signed PDF and not in the file's note, because Documents and notes are read by the
  whole floor. Any new screen that shows it goes through `surveysFor`.
- **Not Good emails every owner**, through `sendMail`, so unsubscribe still applies.
- **The Google review text is offered only after three Goods.** Chris chose this on
  21 Dec 2026 after being told Google's policy forbids asking only happy customers.
  Do not change it either way without asking him.
- It needs the shop's link (`google_review_url`), the `review` text switched on, the
  shop's texting on, and a live consent for the customer's number. The customer taps Yes.
- **The return moves the file to Picked Up** through `applyMove` in `routes/ro.ts`, the same
  code the status route uses. The `vehicle_return` capability is the permission for that
  one move; a transporter still cannot move a file by status.
- **The PDF is written by `lib/pdfdoc.ts`**, not a package. Helvetica, Latin-1 text, JPEG images.

## Signed work orders

Built 29 Dec 2026, a0.8.39 (`lib/workorder.ts`, `routes/workorder.ts`, `web/sign.html`, `web/sign.js`,
`web/work-order.js`, tenant 064). The customer signs the shop's work order on a phone, at their house or
the shop, and is sent a copy.

- **The wording is the shop's** (`work_order_form` in `shop_settings`). The code supplies none, and nobody
  can sign until wording, address and phone are saved. It is copied onto every `work_orders` row.
- **Signed once, never edited or deleted.** A correction is a new one and both stay.
- **The year, make and model come from the VIN.** They can be typed only when the lookup is down or does
  not know the car. The VIN's check digit is always tested, on the server too (`readAnswers`).
- **The latest one signed on a lead goes onto the file** in `leadPhotosToFile`, through `answersToFile`. A file made
  from that lead takes it all. A file that already existed only has blanks filled, and the note lists the
  differences. A deductible already on the file is never changed: it moves commission.
- **`signed_on` says whose the original is.** Unlinking a lead takes back what was signed on the lead and
  leaves what was signed on the file.
- **The customer's link is signed, not stored** (`customerLink`), and stops after 30 days. The page behind it
  names the shop and the car, nothing else.
- **`requested` is used only because the customer ticks Text it on that screen.** Neither box may be ticked for them.
- **`sign.html` is held to WCAG 2.1 AA**, as `return.html` and `checkin.html` are.
- The address and phone are each location's own and are never copied to another.
- **It replaced the sales page** (a0.8.40 and a0.8.41, tenant 065). Sales in the menu opens `sign.html?new=1`.
  `sales.html` only forwards there. Do not bring back the old form or the Mine list: a rep's customers are
  in Leads, and a lead says when its work order is filled in and not signed.
- **The lead is saved before the customer gets the phone**, through `/api/sales/opportunity`, with one key per
  write-up so one sent twice makes one lead. What was filled in is in `work_order_drafts` until it is signed.
- **The drop-off calendar reads `/api/sales/capacity`** (hours, closures, day limit). A new customer is booked with
  the lead; an existing lead through `/api/leads/:id/appointment`, passing `replaces` to move one. Never book from
  it another way: those two hold the day limit. A file's drop-off is changed on the schedule, not here.
- **A draft stays out of `leads`**: lead lists read every column there, and it holds the policy number.

## Sales manager overrides

Built 21 Dec 2026, a0.8.18 (`lib/pay.ts:overrideTerms`, tenant 052). Set on Sales pay,
on the manager: on or off, a percentage, the costs taken out first, and who is under them.

- **Anybody on Sales pay can have one**, a salesperson included. It does not need the
  Sales manager role; do not gate it on a role (tried in a0.8.18, wrong).
- **The shop pays it on top.** It never comes out of the salesperson's commission.
- **It is its own ledger line**, `kind = 'override'`, with `source_user_id` for whose
  sale it was. It is earned when that salesperson's commission is, on their share of a split.
- **A paid override keeps the manager, percentage and costs it was paid on.** Moving
  somebody to another manager must not take back money already paid.
- **A job whose commission was already paid gets no override** when one is set up later.
- One manager per salesperson, one level. No override on a manager's own sales.
- No commission means no override: no pay plan, total loss, cancelled, not payable.
- Set per shop. Bringing a person to another location does not bring it.

## Retention

Decided 30 Aug 2026: a closed file is kept forever as a record; personal data has
a **ten-year** outer limit; files drop to **archival at one year**. Implemented in
`server/src/jobs/retention.ts`, and **dry-run until `RETENTION_ENABLED=1`** is set.
The accounting shell (RO number, dates, amounts, labour) is never purged — it is
the shop's business record. Wholesale and insurance clients are never purged.

## Database logins

Each shop has its own database (`es_<slug>`) — always has. Since a0.2.7 each also
has its own MariaDB login (`es_t<id>`), read/write only, scoped to that one
database. Passwords are **derived** from `TENANT_MASTER_SECRET`, never stored.
Migrations run on the admin connection, which is why tenant logins have no DDL
rights. A row whose `secret_ref` is `DERIVED` fails loudly if the secret is
missing — do not add a fallback to the shared login.

## Known and deliberate

- **`checkin.html` is held to WCAG 2.1 AA and the rest of the app is not.** It is
  the only page a shop's *customers* touch, so it is the only Title III surface.
  Internal pages are an employment/accommodation question. Do not "tidy" the
  accessibility markup out of check-in, and do not assume it applies elsewhere.
- **The web-funnel form inherits that standard**, for the same reason — decided
  17 Sep 2026. It is a public page on the shop's own domain, filled in by
  customers, so it is a Title III surface and check-in's rule applies to it:
  4.5:1 on every label and helper line, not just the body copy. The muted ink of
  the *shop's* own site is usually not good enough — `#8a8178` on paper reads
  3.66:1 and was caught at exactly that, on labels at 10.5px. The desk screens
  behind it (the request queue, the settings, the lead) are internal and are not
  held to it.
  Two things follow from the form being public:
  - **Nothing on it explains its own defences.** The honeypot is never described
    in the markup or the copy. A line telling the customer there is a hidden
    field a robot fills in tells the robot too.
  - **It renders inline into the shop's own div**, so it inherits their fonts and
    colours. Nothing in it may assume a width — the column belongs to their
    layout, and fixed-width controls wrap into nonsense at the first breakpoint
    we never see.
- **Inside the CRM, only strictly necessary cookies are used** (`es_sid`), and
  there is still no analytics of any kind on a shop's own screens. No banner is
  shown there because none is required. Do not add measurement to the
  application without raising it first — a shop's screens are not measured.
- **The marketing pages carry Google Tag Manager (`GTM-T5BC9MZ6`), and it is
  opt-IN.** Added 15 Sep 2026, which reversed the earlier "these pages set
  nothing" position. Four things must stay true:
  - `web/consent.js` is the *only* thing that loads GTM. It does not load until
    somebody clicks Allow. Consent Mode defaults are set to denied before
    anything else runs, so a tag added in the GTM web UI later still cannot fire
    without consent. Do not paste Google's raw snippet into a page — that is
    what the file exists to prevent.
  - **Global Privacy Control is honoured without asking**, because
    `privacy.html` promises it. A GPC browser never sees the banner.
  - The choice lives in `localStorage` under `es_consent`, not a cookie.
  - Decline is one click and the same size as Allow.
  - CSP is widened for Google's hosts **on the public pages only**
    (`src/middleware/security.ts`). The CRM must never inherit that.
- `terms.html` is the **website** terms of use, not the shop service agreement.
  Its load-bearing clause is that the site is marketing material and the shop's
  signed agreement governs where the two differ. Governing law Texas, venue
  Collin County.
- **Sales is in the menu on phones only.** Decided 12 Sep 2026. The work order it opens works at any width.

## Unsubscribe and STOP

One suppression list, two channels, built a0.6.0. Four decisions that must not
be quietly reversed:

- **Per shop** (`suppressions` in each tenant DB); **platform-wide only for hard
  bounces and complaints** (`platform_suppressions` in master).
- **No transactional exemption.** An unsubscribed address gets no password reset
  either. A person in that state needs an owner to set their password, or has to
  re-subscribe first. Do not add a carve-out for "important" mail.
- **Re-subscribing is the customer's**, through `unsubscribe.html` on a signed
  link they hold. There is deliberately no desk route to it.
- **Keyed on the destination, never a `clients.id`** — otherwise editing a
  client or re-importing an estimate un-blocks the address.

The check lives in `sendMail` (`src/lib/mail.ts`) and nowhere else. A refused
send is state `suppressed`, not `failed`; nothing may retry it.

`checkin.html`, a lead conversion and an EMS import deliberately **carry** an
unsubscribed address rather than refusing it, and write a `suppression_hits`
row. The desk screens refuse it. Both behaviours are intentional — see
SERVER-NOTES.

## Invoicing
Being ported from the separate PHP app (`uploads/`, hosted elsewhere, still live).
Decisions are recorded in `QUEUE.md`. Wholesale input is **one text field with
shortcuts** — not a line grid. Read `uploads/app.js` for how input actually works
before building any of it.

## Working notes

- `server/` is the real application. `*.dc.html` at the project root are mockups.
- **An RO number is the last six of the VIN** — in the app and in every mockup.
  Never invent a sequential RO number (`RO 1207`) in sample data.
- **The marketing site ships from `server/web`, not from the mockups.**
  `index.html` is the landing page, `about.html`, `privacy.html` and
  `sms-terms.html` alongside it, styled by `site.css`. The root-level
  `Landing Page.dc.html`, `About.dc.html`, `SMS Terms.dc.html` and
  `Privacy Policy.dc.html` are where the design was worked out — edit the
  shipped copies or the two will drift.
- **The CRM sign-in is `signin.html`**, not `/`. Moved 15 Sep 2026 so the
  landing page could own the root. Everything that redirects to sign-in points
  there.
- **Only the marketing pages are indexable.** `src/middleware/security.ts` holds
  an explicit allowlist; everything else is served `noindex`. `checkin.html` and
  `unsubscribe.html` are public but deliberately cloaked. Keep `robots.txt` in
  step with the allowlist — the header is what enforces it.
- **`easyshopauto.com` is hard-coded** in canonical/OG/sitemap URLs.
- **`npm run indexnow`** pushes changed URLs to Bing and the other IndexNow
  participants after a deploy; ownership is the `<32-hex>.txt` file in `web/`.
  **Google does not participate in IndexNow** — it finds changes from the
  sitemap, so anything claiming to push instantly to Google is wrong.
- `server/web/*` is served straight off disk — no build, no restart, just the file
  and a hard refresh. Anything under `server/src/` needs
  `npm run build && sudo systemctl restart easyshop`.
- `QUEUE.md` holds queued work and decisions; `SERVER-NOTES.md` is the build
  receipt per shipped item.
