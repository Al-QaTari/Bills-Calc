# Bills-Calc API (Cloudflare Worker)

The API the Flutter app talks to. Contract: `CONTRACT.md`.

Free tier only: Cloudflare Workers free plan, plus his existing Neon database through Hyperdrive.
No card, no paid add-on, no background polling, no second account while the guard is off.

This folder deploys itself: a push to `main` that touches `api/**` runs
`.github/workflows/deploy-api.yml`, which installs, typechecks, tests and deploys.

## What exists today (step a: skeleton)

| Endpoint | State |
|---|---|
| `GET /v1/health` | done, never touches the database |
| `POST /v1/auth/google` | done: verifies the Google ID token, creates his account on first sign-in, returns a 7-day session |
| `GET /v1/me` | done |
| `POST /v1/auth/logout` | done (`{"allDevices": true}` bumps the account's session version) |
| `GET /v1/snapshot` | done: market, auction rows, yield series and the wallet in one call |
| `POST /v1/ledger/preview` | done: the confirm card's numbers, nothing stored |
| `GET /v1/ledger/export` | done: the whole ledger as a CSV file, fees and actuals included |
| `POST /v1/ledger/bills` | done: create, computed server-side, returns the new snapshot |
| `PATCH /v1/ledger/bills/{id}` | done: version-checked, no silent overwrite |
| `POST /v1/ledger/bills/{id}/confirm` | done: one statement field at a time |
| `DELETE /v1/ledger/bills/{id}` | done: version-checked |
| `POST /v1/auth/code` | done: claims the one-day code, five wrong guesses burn it |
| `GET /v1/snapshot` (admin block) | done for him: pending requests, the live code, customers as totals only |
| `POST /v1/admin/requests/{id}/approve` | built, refused while the customer surface is closed |
| `POST /v1/admin/accounts/{id}/code` | built, same refusal |
| `GET /v1/admin/gate` | done: the switch, why it is where it is, and who it would lock out |
| `POST /v1/admin/gate` | done: open or close it in one call, audited, no deploy |
| `POST /v1/admin/accounts/{id}/suspend|resume` | done |
| `PATCH /v1/admin/accounts/{id}/subscription` | done |
| `POST /v1/admin/accounts/{id}/remind` | done: sends the subscription date to that account's linked chat |
| `POST /v1/account/delete` | done: permanent self-delete, `DELETE` in the body to confirm |
| `POST /v1/notifications/read` | done: mark one, several or all as read |
| `POST /v1/admin/refresh` | done: «تحديث سريع», re-reads the database, returns a fresh snapshot |
| `POST /v1/admin/scrape` | done: dispatches the scrape workflow, or says honestly why it cannot |
| `GET /v1/admin/db` | done: which role the Worker uses, whether RLS is on, whether 003 has run |
| `GET /v1/admin/audit` | done: the admin audit trail, newest first, paged with `before` |

`src/market.ts` builds the market block, the auction rows and the yield series from `cbe_t_bills`,
with the next-auction rule copied from `ui/home_page.py` so the app and the Streamlit page cannot
disagree. `src/money.ts` and `src/ledgerView.ts` are ports of `treasury_core/calculations.py` and
`ledger.py`, tested against the Python reference values and the app's own expectations.

One thing it handles that is easy to get wrong: `cbe_t_bills.session_date` is TEXT in **DD/MM/YYYY**,
not ISO. Sorted as text, 10/12/2026 comes before 06/12/2026. The module parses it
(`parseSessionDate`) and returns ISO dates, which is what the contract and the app use.

## Run it locally

```bash
cd api
npm install
npm run typecheck   # tsc --noEmit
npm test            # 169 tests, no network, no database
npm test            # +4 more against a wasm Postgres if @electric-sql/pglite is installed
npm run dev         # local Workers runtime on http://127.0.0.1:8787
```

## Database connections

One postgres.js client per request, closed when the response is on its way; Hyperdrive does the real
pooling. A client cached in the isolate was the first version, and it broke on the first request
after Neon suspended: the isolate was alive, the socket underneath it was not.

`withAccount` runs every query inside a transaction that sets `app.account_id`, and retries that
transaction **once** on a connection-level failure, but only when the work is safe to run twice.
Reads pass `{ retry: true }`. Writes do not, because a write that may already have committed must
never be replayed: they fail with `503 db_connection_lost` and an Arabic sentence telling him to
check the wallet before repeating. `isConnectionError` matches only socket failures and Postgres
57P01/57P02/57P03, so a syntax error or a unique violation still surfaces as itself.

## Admin refresh and the scrape button

Two admin-only routes behind the admin screen.

`POST /v1/admin/refresh` re-reads the database and returns the same body `GET /v1/snapshot` returns,
always with a body and never a 304, so «تحديث سريع» is one call. It scrapes nothing and dispatches
nothing: if the market data itself is stale, that is what the second route is for.

`POST /v1/admin/scrape` starts the full scrape, which cannot happen in the Worker (the scraper is
Python, in the Bills-Calc repository, and it is the only writer of `cbe_t_bills`). It dispatches
workflow `scheduled_scrape.yml` on `main` with `gated=false`, so a manual run always scrapes, and
answers one of:

- `200 {"status":"accepted","runId":…,"runUrl":…}` — dispatched.
- `200 {"status":"alreadyRunning","runUrl":…}` — a run is in flight; nothing is dispatched, because two
  runs at once is how a table gets half-written. `{"force": true}` dispatches anyway.
- `503 scrape_not_configured` — `GITHUB_DISPATCH_TOKEN` is not set. It refuses before touching GitHub
  and names the secret in the message, rather than reporting a scrape that never started.
- `502 scrape_unauthorized` / `scrape_workflow_missing` / `scrape_failed` — GitHub refused, the workflow
  is not there, or the call failed.

The secret is a **fine-grained GitHub token** with `Actions: write` on `Al-QaTari/Bills-Calc` only
(Repository access: only that repository; Permissions: Actions read and write; nothing else). Set it
with `wrangler secret put GITHUB_DISPATCH_TOKEN`. `GITHUB_REPO` is an optional override for the
`owner/repo`; it defaults to `Al-QaTari/Bills-Calc`.

## Sessions and devices

A session row is a sign-in, not a device. The same phone signing in five times leaves five rows, and
counting rows is what made the app report eight devices for one person.

- **Lifetime: 7 days** (`SESSION_TTL_DAYS` in `src/session.ts`, the same number the token carries in
  `exp`). A row older than that is dead and is not counted, whether or not anything deleted it.
- **Valid** = `revoked_at is null` and younger than the lifetime.
- **Voiding**: a logout with `allDevices: true` bumps `accounts.session_version` and marks every row
  `revoked_at = now()`, so the device list agrees immediately instead of counting tokens that
  `requireSession` already refuses. A suspension does the same. The rows are kept, because the
  previous-login field is read from them.
- **Pruning**: on every sign-in, one bounded delete for that account only, at most 500 rows: rows past
  the 7-day lifetime, or revoked more than a day ago. No cron job, no scheduled Worker.
- **Counting** lives in `summarizeSessions` in `src/session.ts` and nowhere else: distinct user agents
  among valid rows (`devicesCount`), valid row count (`sessionsCount`), and the newest valid sign-in
  that is not the current session (`lastLoginAt`). It is a pure function, so the tests below prove it
  without a database.

Migration `sql/003_sessions_devices.sql` adds `revoked_at` and must run **before** this Worker is
deployed; `GET /v1/admin/db` reports `sessionsRevokedAt: true` once it has.

Known limit: two devices that send an identical user agent count as one. Fixing that needs a device id
from the app (`X-Device-Id`), which is an app-side change, not an API one.

## The emergency brake, and DDL

`READ_ONLY_MODE=1` in the Worker's environment stops every write and keeps the site
readable: GET and HEAD pass, the auth routes and `POST /v1/admin/refresh` pass, and
everything else answers `503 read_only_mode` with a message the app shows as it is
(`src/read-only.ts`). The allow-list is a list of what stays open, so a route added
later is refused during an incident rather than accidentally writable. Turning it off
is the same variable removed or set to anything else.

Migrations are DDL, and DDL is a deliberate act: `scripts/migrate.mjs` refuses to
apply anything unless `MIGRATIONS_ALLOWED=1` is set in the environment. `--dry-run`
is always allowed because it changes nothing. The point is that a migration runs
because someone decided to run it, not because a script happened to be on a path.

## Access codes

Six digits, HMAC'd in the database, single use, five wrong guesses burn it, one live code per account.
Two lengths are chosen at issue time, and they are different things:
- **`grantDays`, required**: how long claiming the code pays for - exactly 30, 90 or 365
  (`assertGrantDays` in `src/codes.ts`, and a check constraint in `sql/030`). Nothing defaults: a
  missing value is refused with `grant_days_required`. A code issued before 030 carries none, and
  claiming it is refused with `code_has_no_grant` instead of guessing.
- **`ttlHours`, optional**: how long the code itself stays valid - default 24, bounded server-side to
  1 hour .. 1 year (8760 hours) by `assertCodeTtlHours`. The screen's choices in hours: 24 (1 day),
  168 (1 week), 720 (1 month), 2160 (3 months), 4320 (6 months), 8760 (1 year).

`POST /v1/admin/accounts/{id}/code` and `POST /v1/admin/requests/{id}/approve` both take
`{"grantDays": 90, "ttlHours": 168}`. The response returns the expiry it used plus `grantDays`, with
`daysLeft`, `hoursLeft` and a ready `validUntil` string.

## Caching

Every response the Worker produces, including errors, 304s and preflights, is
`Cache-Control: private, no-store, max-age=0`, `Pragma: no-cache`, and `Vary: Origin, Authorization`.
The wallet, the notifications and the admin block are per-account, and a shared cache serving one
customer's wallet to another is the worst failure this product can have, so nothing is cacheable at
the edge. Nothing is public: the market feed the app reads is a static file on GitHub Pages, which is
public by design and cached there, not here.

The snapshot's `ETag` is computed over the account id as well as the body, so a 304 can only ever
confirm a copy issued to the same account. `src/cache.ts` holds the policy and `test/cache.test.ts`
pins it.

## The customer surface switch

One row decides whether customers can use the product: `app_settings.multi_account_enabled`
(`sql/039`). It ships `'0'`, and the whole API treats anything but a row that says `'1'` as closed -
a missing row, a missing table (a Worker ahead of its migration), a failed read.

- `src/gate.ts` is the only reader. `mayCreateAccount()` refuses every identity but
  `ADMIN_GOOGLE_SUB` while the gate is closed, and `requireSession()` refuses a customer's existing
  session on their next request. `assertGateOpen()` guards every admin action that could create or
  activate a second account: approve, code, resume, and a subscription change for another account.
- `GET /v1/admin/gate` and `POST /v1/admin/gate {"open": true|false}` move and report it. The flip is
  audited, needs no deploy in either direction, and never touches a customer's rows.
- `MULTI_ACCOUNT_ENABLED` in `wrangler.jsonc` is the **brake**, not the switch, and ships `"1"`. Set
  it to `"0"` to force the gate shut whatever the row says; that is the emergency stop that needs a
  deploy.

Opening the gate is the last step, not the first: the maturity and market alerts still fan out to a
single `TELEGRAM_CHAT_ID` on the Python side, so a customer would get no Telegram alert of either
kind until that is built. See `sql/README.md` for the migration order.

## Deploy checklist (this path: two repo secrets, then push)

0. Apply the pending SQL migrations in numeric order in the Neon SQL editor **before** deploying the Worker. `039_multi_account_switch.sql` and `040_telegram_link_customer.sql` are the two this patch adds: 039 creates the switch (closed) and 040 lets a customer's own webhook link its Telegram chat. 039's grants are guarded on the `bills_api` role; if that role was created after the file ran, run 039 once more. `sql/008_consent.sql` must be in place before the consent-aware Worker serves requests; deploy that Worker before allowing sign-in from the updated app.
   Then `GET /v1/admin/db` must show `"sessionsRevokedAt": true`.

1. He creates a Cloudflare account at dash.cloudflare.com: email and password, no card, then
   verifies the email. Nothing to pay and nothing to enter.
2. He creates an API token: Cloudflare dashboard -> My Profile -> API Tokens -> Create Token ->
   the "Edit Cloudflare Workers" template -> Create. It is shown once; copy it.
3. He finds the account id: dashboard -> Workers & Pages -> the Account ID is in the right-hand
   column. Copy it.
4. In GitHub: this repo -> Settings -> Secrets and variables -> Actions -> New repository secret,
   twice:
   - `CLOUDFLARE_API_TOKEN` (from step 2)
   - `CLOUDFLARE_ACCOUNT_ID` (from step 3)
5. He pushes a change that touches `api/**` (or runs the workflow by hand: Actions tab ->
   Deploy API -> Run workflow). The run installs, typechecks, tests and deploys, and its log
   prints the address: `https://bills-calc-api.<account>.workers.dev`.
6. Two Worker secrets, added once in the dashboard (Workers & Pages -> bills-calc-api -> Settings ->
   Variables and Secrets -> Add):
   - `SESSION_SECRET`: a long random string (40+ characters)
   - `ADMIN_GOOGLE_SUB`: his Google subject id. To get it: sign in once with only `SESSION_SECRET`
     set; the refusal `account_not_provisioned` carries `sub` in its body while `ADMIN_GOOGLE_SUB`
     is empty, then he pastes it in and signs in again. No debug flag, no extra deploy.
7. `GOOGLE_CLIENT_ID` is not a secret: it goes in `wrangler.jsonc` under `vars` and gets committed.
8. Hyperdrive (the database connection), once: dashboard -> Storage & Databases -> Hyperdrive ->
   Create -> paste the Neon **direct** connection string (pooling off) -> create. Copy the
   Hyperdrive id into the `hyperdrive` binding in `wrangler.jsonc`:
   ```jsonc
   "hyperdrive": [{ "binding": "DB", "id": "<the id>" }]
   ```
9. `api/sql/001_accounts.sql` is applied to Neon once (accounts and sessions only; additive).

Nothing here needs a terminal beyond the push, and nothing needs a card.

## Layout

```
api/src/index.ts        router, CORS, error envelope
api/src/google.ts       Google ID token verification (RS256, cached JWKS)
api/src/session.ts      HS256 session token, 7 days
api/src/accounts.ts     account store + the single-account guard
api/src/db.ts           postgres.js over Hyperdrive, per-account transaction
api/src/cache.ts        the cache policy: private, no-store, Vary on Authorization
api/src/codes.ts        the one-day code: generation, HMAC, attempts, expiry
api/src/market.ts       market block from cbe_t_bills
api/src/money.ts        the money formulas, ported from treasury_core and ledger.py
api/src/ledgerView.ts   the wallet block: expected net, timeline, upcoming maturity
api/src/handlers/       health, auth, snapshot, ledger, admin
api/test/               169 tests: session, sessions, accounts, bills, scrape, csv, google, guard, codes, cache, db, router, market, money, ledger view, format
                        pglite.snapshot.test.ts runs nine more against a real Postgres in wasm: it
                        applies sql/001 and sql/003 and checks the snapshot it produces. Optional,
                        skipped unless `npm i --no-save @electric-sql/pglite`.
api/sql/                migrations
```

### Retention

Two periods only, and nothing else is claimed:

- Worker application logs: seven days. That is what
  [Cloudflare Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
  keeps. Logs go through `src/logging.ts` and exclude account identifiers,
  addresses, row values, request bodies, and upstream errors. Automatic
  invocation logs are disabled. Do not enable a log destination that keeps them
  longer without recording the new period here.
- Deleted bills: thirty days in the trash, then the daily Cron (`15 2 * * *`)
  removes them for good (`purgeExpiredTrash`).

Neon point-in-time history is set by the Neon plan, not by this code. The Free
plan keeps 6 hours of instant-restore history
([Neon free plan limits](https://neon.com/faqs/free-plan-limits-and-quotas)).
To read the real value for this project: Neon console, project, Settings,
Instant restore (history window), or `neonctl projects get <id>` and read
`history_retention_seconds`. It was not read here: there is no Neon access in
the build environment.

### Session key rotation and access codes

Set `SECRET_CODE` as a Worker secret (at least 32 randomly generated characters,
different from `SESSION_SECRET`) before deployment. Existing codes were hashed
with the session key and must be reissued after the cutover; there is no fallback
that would keep using the session key for codes. For session key rotation, set
`SESSION_KID` with the new key, and set `PREVIOUS_SESSION_KID` and
`PREVIOUS_SESSION_SECRET` to the old key's ID and secret. The default old ID is
`v1`, including tokens issued with no key ID. Remove the two previous-key values
once the last old session's seven-day lifetime has elapsed.
