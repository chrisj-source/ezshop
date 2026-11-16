# Easy Shop — code review brief

For a full security and structure review of this repo (a0.9.0). Paste or point
the reviewer at this file first.

## What this is

A multi-tenant collision-shop CRM. Fastify + TypeScript on Node 22, MariaDB,
Redis (optional), served behind nginx on one DigitalOcean droplet. No front-end
build: `web/*` is plain HTML/JS served off disk. `src/` compiles with `tsc` to
`dist/`.

- `src/server.ts` — boot, route registration, background jobs
- `src/middleware/` — `security.ts` (CSP, CSRF origin check, noindex
  allowlist), `context.ts` (session → user → company → capabilities)
- `src/routes/` — one file per area
- `src/lib/` — business logic (pay, consent, sms, mail, referrals, pipeline…)
- `src/db/` — `master.ts` (platform DB), `tenant.ts` (per-shop pools)
- `db/master.sql`, `db/tenant.sql` — base schemas; `db/migrations/{master,tenant}/`
- `web/` — every page; `shell.js` is shared nav/API helper
- `CLAUDE.md`, `SERVER-NOTES.md`, `QUEUE.md` — decisions and build receipts.
  Many "do not change" rules live in `CLAUDE.md`; read it before suggesting fixes.

## Tenancy model (the most important thing to check)

- One master DB (`easyshop_master`): companies, users, memberships, sessions,
  platform suppression, `company_databases`.
- One DB per shop (`es_<slug>`). Since a0.2.7 each has its own MariaDB login
  `es_t<id>`, read/write only on that DB, password derived from
  `TENANT_MASTER_SECRET` (`lib/tenant-credentials.ts`). Migrations run on the
  admin connection.
- Every tenant query goes through `tq / tqOne / texec(companyId, …)`. The
  `companyId` must always come from `ctx.company!.id`, never from the request.

## Where to look hardest

1. **Cross-tenant reads.** Any route that takes an id from the URL/body and
   uses it against a tenant DB without the company coming from the session.
   Also the combined-reports grants (locations).
2. **Capability checks.** Every route should call `requireCompany` and check a
   `ctx.caps.*` flag. Look for routes that forgot. Financial documents and
   internal notes must 404 / be absent for people without the capability.
3. **Public endpoints.** `/api/f/*` (website booking form — CSRF-exempt by
   design, Origin allowlist is the gate, no-Origin refused), `checkin`,
   `unsubscribe`, Twilio webhooks (signature only), Resend webhooks, demo
   request. These are the internet-facing surface.
4. **SQL.** Parameterised throughout via `?`. Flag any template-string
   interpolation of user input into SQL. Some `${...}` interpolation is of
   constants (column lists, PARKED list) — confirm each.
5. **Secrets.** `CREDENTIALS_KEY` seals Twilio tokens (`lib/secretbox.ts`);
   tokens must never reach a response. Session cookie `es_sid` only.
6. **Uploads.** `routes/documents.ts`, `routes/ems.ts`, `lib/storage.ts` — path
   handling, type checks, size limits.
7. **XSS.** Front-end builds HTML strings; everything user-supplied should go
   through `esc()`. New CRM files: `web/crm*.js`, `leads-setup.html`,
   `referrals.html`, `tasks.html`, `record.js`.
8. **Money logic.** `lib/pay.ts` reconcile — paid lines must never be rewritten.

## Structure review

- Route files are large (`ro.ts`, `leads.ts`, `board.html` ~5k lines). Flag
  what should be split and where logic belongs in `lib/` instead.
- a0.9.0 (CRM) was written quickly and has not been compiled or run: expect
  type errors and duplicated helpers between `leads.html` (old) and `crm*.js`
  (new).

## Running it locally

```
cp .env.example .env     # fill in a LOCAL MariaDB, not production
npm install
npm run build
npm run migrate
npm start
```
Use a local or throwaway database. Do not point a review tool at production.
