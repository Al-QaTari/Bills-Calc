# Bills-Calc API contract, v1

For the Flutter app (`Al-QaTari/Bills-Calc-App`) and the new Worker API.
Written 11/12/2026. Status: built and deployed. The Worker in this directory
implements every route below, the PGlite suite runs them against the real
migrations and row-level security, and the Flutter app talks to it. What this
document still describes is the contract, not a plan.

The app talks to one Worker, the Worker talks to his existing Neon Postgres.
The Worker does not scrape, does not send Telegram, does not host the web build.
Those stay where they are: scraping and alerts in GitHub Actions, the web app on GitHub Pages.

---

## 1. Ground rules

- Base URL: `https://<worker>.<account>.workers.dev/v1` (exact name set at deploy time).
- Every response is JSON, UTF-8. Every request body is JSON.
- Field names are **camelCase and match the Dart models exactly** (`TenorQuote.yield` → `"yield"`), so the client maps by name and nothing has to be translated.
- Dates are Cairo calendar dates, `"YYYY-MM-DD"`. Timestamps are RFC 3339 UTC, `"2026-12-11T09:20:00Z"`. The client formats for display (it already does).
- Yields are numbers with 3 decimals (percent, e.g. `25.130`). Money is EGP as a JSON number rounded to 2 decimals. No strings for numbers.
- One call loads the whole app: `GET /v1/snapshot`. Every mutation returns a fresh snapshot in the same shape, so the client never merges or patches its own cache. This is deliberate: it removes a whole class of "the number didn't update" bugs on weak phones.
- The app re-reads the snapshot on open when its cached copy is older than **10 minutes** (main's decision, 11/12/2026), and always after a mutation.
- Free tier only: the Worker runs on Cloudflare's free plan and the API must not poll the database. No background loops, no timers, no keep-alive pings. Every database touch is caused by a user request or by the scrape.

---

## 2. Auth

1. The app signs the customer in with Google and gets a Google **ID token** (JWT).
2. `POST /v1/auth/google` with that token. The Worker verifies signature against Google's keys, plus `aud`, `iss`, `exp`. This is the only place a Google token is checked.
3. The Worker returns its own **session token**: an HS256 JWT, 7 days, carrying `accountId`, `sessionId`, `sessionVersion`. Cheap to verify on every request (no CPU-heavy crypto, which matters on the free plan).
4. Every authenticated request sends `Authorization: Bearer <sessionToken>`. Inside the same transaction the Worker reads the account row and rejects the request if `status != 'active'`, if `paidUntil < today`, or if `sessionVersion` no longer matches (that is how a suspend or a logout-everywhere takes effect immediately, not when the token expires).

Account states: `pendingApproval` → (he approves + customer enters the one-day code) → `active` → `readOnly` (paidUntil passed and the grace month is over) / `suspended` (manual) / `blocked` (email blocked). `expired` is the pre-023 value and is read as `readOnly`.
A pending account can only call `/v1/auth/code`, `/v1/me`, `/v1/auth/logout`. An expired or suspended account can read nothing and write nothing: the app shows the lock screen.

Errors:

```json
{"error": {"code": "code_invalid", "message": "الكود غير صحيح أو منتهي الصلاحية."}}
```

`code` is a stable machine string the client can branch on. `message` is a short formal Arabic sentence the client may show as-is. HTTP status carries the class: 400 bad input, 401 no/expired session, 403 not allowed (state, role), 404 missing, 409 conflict (stale version, code already used), 429 rate limited, 503 database unavailable.

---

## 3. Endpoints

> The authoritative route list is `CONTRACT.routes.md`, generated from the route table
> in `src/index.ts` by `test/contract.test.ts`; CI fails when the two disagree. The
> table below is the same routes with what each one is for, kept by hand.

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/v1/health` | anyone | liveness, no database touch |
| GET | `/v1/health/db` | anyone | readiness: the same answer plus one real statement against the database |
| GET | `/v1/feed` | anyone | the public market feed: cacheable (`public, max-age=300`) and limited to 60 requests a minute per address, answered `429 rate_limited` beyond that |
| POST | `/v1/auth/google` | anyone | exchange Google ID token for a session |
| POST | `/v1/auth/code` | pending account | claim the one-day code, activate |
| POST | `/v1/auth/logout` | any session | `{"allDevices": true}` bumps sessionVersion and keeps this device signed in; `{"allDevices": true, "keepCurrent": false}` ends every session, this one included, and returns no token |
| GET | `/v1/me` | any session | account + permissions, no snapshot |
| GET | `/v1/account/devices` | any session | one row per device: `deviceId`, `sessions` (a count), `current`, `userAgent`, `lastSeenAt`; live sessions of the last 7 days only |
| DELETE | `/v1/account/devices/{deviceId}` | any session | ends every session of that device; the path is the device key the list showed, never a session id; `404 device_not_found` for a device that is not the caller's |
| | | | the account block carries `requestedAt`: when the account row was created, ISO-8601 UTC, e.g. `2026-12-14T07:30:00Z`. It is what the waiting screen shows, and it is additive - a build that does not know it ignores it. |
| GET | `/v1/snapshot` | active account | everything the app renders |
| GET | `/v1/ledger/export` | active account | the whole ledger as a CSV file |
| POST | `/v1/ledger/preview` | active account | compute a bill without saving |
| POST | `/v1/ledger/bills` | active account | save a bill |
| PATCH | `/v1/ledger/bills/{id}` | active account | edit dates/note/actuals, needs `version` |
| POST | `/v1/ledger/bills/{id}/confirm` | active account | confirm one field from the bank statement |
| DELETE | `/v1/ledger/bills/{id}` | active account | delete, needs `version` |
| POST | `/v1/account/delete` | active account | permanent self-delete, requires `{"confirm": "DELETE"}` |
| POST | `/v1/account/telegram/link` | active account | returns a one-time deep-link code |
| GET | `/v1/account/notifications/prefs` | active account | the two switchable alert kinds |
| PATCH | `/v1/account/notifications/prefs` | active account | `{"market": false}` and/or `{"maturity": true}` |
| POST | `/v1/notifications/clear` | active account | delete your own notifications; `{"ids": [...]}` optional |
| POST | `/v1/telegram/webhook/{secret}` | Telegram | bot updates, the secret in the path (checked) |
| POST | `/v1/admin/refresh` | admin | «تحديث سريع»: re-read the database, return a fresh snapshot |
| POST | `/v1/admin/scrape` | admin | start the full scrape; body `{"force": true}` optional |
| POST | `/v1/admin/requests/{accountId}/approve` | admin | approve + issue its code; body `{"grantDays": 90}` |
| POST | `/v1/admin/requests/{accountId}/reject` | admin | reject a pending signup |
| POST | `/v1/admin/accounts/{accountId}/code` | admin | reissue a code (revokes the old one); body `{"grantDays": 90, "ttlHours": 72}` |
| POST | `/v1/admin/accounts/{accountId}/suspend` | admin | suspend, bumps sessionVersion |
| POST | `/v1/admin/accounts/{accountId}/resume` | admin | lift a suspension |
| PATCH | `/v1/admin/accounts/{accountId}/subscription` | admin | `{"paidUntil": "2027-03-01"}` |
| POST | `/v1/admin/accounts/{accountId}/remind` | admin | send the renewal reminder now |
| GET | `/v1/admin/audit` | admin | the audit trail, newest first (`?limit=&before=`) |

The admin block is only ever populated for his account; for everyone else `admin` is `null`.

Each entry of `admin.clients` carries `accountId`, `name`, `email`, `state`, `status`, `detail`,
`isAdmin`, `isMe`, `paidUntil`, `paidDaysLeft`, `codeExpiresAt`, `codeDaysLeft`, `billsCount`,
`nominal` and `canSuspend`.

### The two admin buttons

`POST /v1/admin/refresh` returns exactly the `GET /v1/snapshot` body, always with a body (no `304`, the
`If-None-Match` header is ignored). It reads the database; it never scrapes.

`POST /v1/admin/scrape` dispatches the `scheduled_scrape.yml` workflow on `main` and answers:

```json
{"ok": true, "workflow": "scheduled_scrape.yml", "status": "accepted",
 "runId": 901, "runUrl": "https://github.com/Al-QaTari/Bills-Calc/actions/runs/901",
 "message": "تم إرسال طلب تحديث السوق. يبدأ خلال ثوانٍ ويستغرق دقائق."}
```

`status` is `accepted`, or `alreadyRunning` when a run is in flight (then nothing is dispatched and
`runId`/`runUrl` point at the run already going). `{"force": true}` in the body dispatches even then.
Failures are honest and never a fake success: `503 scrape_not_configured` when
`GITHUB_DISPATCH_TOKEN` is absent, `502 scrape_unauthorized`, `502 scrape_workflow_missing`,
`502 scrape_failed`. Every one carries an Arabic `message` the app can show as it is.

### How long a code lasts

He chooses the lifetime when he issues the code; it is not a constant.

- **Unit: hours**, everywhere. `POST /v1/admin/accounts/{accountId}/code` takes `{"ttlHours": 168}`.
- **The choices the screen offers**, in the order he gave them:

| Choice | Hours |
|---|---|
| 1 day | 24 |
| 1 week | 168 |
| 1 month | 720 |
| 3 months | 2160 |
| 6 months | 4320 |
| 1 year | 8760 |

- **Default 24** when the body is empty or the field is absent. Approving a signup issues the default.
- **Bounds, enforced server-side**: 1 hour minimum, 1 year (8760 hours) maximum. Anything else is
  `400` with `code_ttl_too_short` / `code_ttl_too_long` / `code_ttl_invalid` and an Arabic message. A
  client bug cannot issue a code for ten years.
- **Response** carries what was actually used:

```json
{
  "accountId": "…", "code": "482913", "ttlHours": 168,
  "expiresAt": "2026-12-18T16:30:00Z",
  "daysLeft": 7, "hoursLeft": 168,
  "validUntil": "18/12/2026 · 6:30 م"
}
```

`daysLeft` and `hoursLeft` are rounded up, and `validUntil` is the Cairo date and time ready to show, so
the screen does not compute anything.

Nothing else about the code changes: six digits, single use, five wrong guesses burn it, one active code
per account, and issuing a new one revokes the previous one.

Countdowns in the admin block, so the client page never does date arithmetic of its own:
`admin.code` carries `expiresAt` plus `daysLeft` and `hoursLeft` (rounded up, so a code with 40
minutes left says 1 day and 1 hour), and each entry of `admin.clients` carries `paidDaysLeft` (same
rule as the account block) and, when that client is holding a live code, `codeExpiresAt` and
`codeDaysLeft`. Both are `null` when there is nothing to count.

---

## 4. The snapshot

`GET /v1/snapshot` → 200. Trimmed example; the field names are the contract:

```json
{
  "account": {"name": "محمد القطري", "email": "m@example.com", "isAdmin": true, "paidUntil": "2027-01-01", "paidDaysLeft": 21, "state": "active"},
  "market": {
    "nextAuction": {"date": "2026-12-13", "lastRecordedDate": "2026-12-10"},
    "totalAuctions": 295,
    "quotes": [
      {"tenor": 91, "yield": 25.130, "change": -0.124, "lastAuctionDate": "2026-12-10", "trend": [24.9, 25.0, 25.13]}
    ]
  },
  "auctionRows": [{"date": "2026-12-10", "tenor": 91, "yield": 25.130, "change": -0.124}],
  "yieldSeries": [{"tenor": 91, "points": [{"date": "2026-09-10", "value": 25.3}]}],
  "wallet": {
    "summary": {"nominal": 750000, "expectedNetProfit": 46440},
    "upcoming": {"tenor": 182, "netAmount": 244313, "date": "2026-12-21", "daysLeft": 11},
    "entries": [],
    "bills": [
      {"id": "9f1c…", "version": 3, "faceValue": 500000, "tenorDays": 91, "yieldRate": 25.13,
       "taxRate": 20, "issueDate": "2026-12-10", "maturityDate": "2027-03-11", "status": "open",
       "expectedNet": 23046.15, "saleNet": null, "actualCreditDate": null, "isHeld": true}
    ],
    "billsCount": 1,
    "dataUpdatedAt": "2026-12-11T07:00:00Z"
  },
  "notifications": {
    "telegramStatus": "متوقف", "lastLogin": "9:12 مساءً", "lastLoginAt": "2026-12-10T19:12:00Z",
    "devicesCount": 1, "sessionsCount": 3, "sessionLifetimeDays": 7,
    "prefs": {"market": true, "maturity": true}, "unreadCount": 2,
    "items": [{"category": "security", "title": "دخول جديد من جهاز مختلف", "subtitle": "…", "tone": "unread", "linkLabel": "الأجهزة والجلسات"}]
  },
  "admin": null,
  "dataUpdatedAt": "2026-12-11T07:00:00Z",
  "dataSource": "live",
  "writesEnabled": true
}
```

Rules behind those fields:

- `market.quotes`: one per tenor 91/182/273/364, the latest auction for each. `change` = difference from the previous auction of the same tenor (that is how the app's home cards read it). `trend` = the last 7 auctions of that tenor, oldest first.
- `auctionRows`: the last 500 auctions, newest first. The app paginates locally, so this is one array, not a paged endpoint.
- `yieldSeries`: the last 13 points per tenor, matching the chart on the market screen.
- `wallet.entries`: derived server-side from the account's bills (purchase debit, maturity credit, sale proceeds). The client renders, it does not compute.
- `wallet.bills`: one entry per bill, and the array the app edits, sells and deletes from. `status` is
  computed here and is exactly `open`, `sold` or `settled`: **sold** when the bill was sold on the
  secondary market (`soldOn` set), **settled** when the money was credited at maturity
  (`actualCreditDate` set), **open** otherwise, including a bill whose maturity date has passed and has
  not been credited yet. The app must never infer sold or settled from a null field. `expectedNet` is
  the server's own number with the fees included (the movements list does not carry the purchase and
  custody fees, so the app cannot compute it correctly). `version` is on every row, and it is what
  `PATCH` and `DELETE` must send. `isHeld` answers the same question the wallet summary asks.
- `notifications`: login events, yield alerts sent, maturity alerts for this account's bills. `tone` is `unread`/`read`.
- `notifications.devicesCount` is **distinct devices**, not sign-ins: distinct user agents among the
  sessions that are still valid. `sessionsCount` is the number of valid session rows, which is a
  different question (one device can hold several). A session is valid while it is younger than
  `sessionLifetimeDays` (7) and has not been voided by a logout-everywhere or a suspension.
  `lastLoginAt` is the previous sign-in, not the current one, as an ISO timestamp; `lastLogin` is the
  same value as a ready Arabic-clock string.
- `account.paidDaysLeft`: whole days left on the subscription on the Cairo calendar, today counting as
  0 and a past date going negative. `null` when there is no paid date. The app shows it; it does not
  subtract timestamps.
- `dataSource` is `"live"`, or `"snapshot"` when the database is unavailable and the Worker is serving its last cached market copy. With `"snapshot"`, `writesEnabled` is `false` and the app shows the stale banner with the timestamp. The ledger then comes from the app's own last copy.

Conditional reads: the response carries `ETag`, computed over the account id and the body, so a 304
can only confirm a copy issued to the same account.

Caching: every response is `Cache-Control: private, no-store, max-age=0` with `Vary: Origin,
Authorization`. Nothing is cacheable at the edge, because every payload here is either per-account or
carries an account id in its body. The public market feed stays a static file on GitHub Pages.

## Notification preferences (added with patch 2)

Two kinds are the customer's to switch: `market` (shared yield alerts) and `maturity` (alerts about
their own bills). Security and account messages - a new sign-in, a suspension, a renewal reminder -
are always sent and have no switch: they are the record of what happened to the account.

`GET /v1/account/notifications/prefs` → `{"market": true, "maturity": true}`

`PATCH /v1/account/notifications/prefs` with `{"market": false}`, `{"maturity": true}`, or both.
A field left out keeps its value, so a screen can send one switch at a time. The answer is the stored
state, not the request: `{"market": false, "maturity": true}`. A value that is not a boolean, or a body
that sets neither, is `400 invalid_input`.

The same two values also arrive in the snapshot's `notifications.prefs`, so the screen renders the
switches without a second call. Defaults are `true` for every account.

`POST /v1/notifications/clear` deletes the rows themselves, not a flag: `{}` clears every notification
of the calling account, `{"ids": [...]}` clears exactly those. The answer is `{"ok": true, "deleted": n}`
with the number of rows that actually went, so an id belonging to another account deletes nothing and is
not counted. `ids` that is not a non-empty array of UUIDs is `400 invalid_input`. The statement carries
`account_id = <the session's account>` and the table's policy is owner-only (sql/026), so the delete
cannot reach another customer's rows. `POST /v1/notifications/read` stays what it was: it sets `read_at`
and the row remains in the list.

Enforced at the sender, not at the screen. In the Worker every account-targeted Telegram message goes
through `sendAccountAlert` (api/src/telegram.ts), which refuses to send a `market` or `maturity`
message whose switch is off, so a switched-off kind makes no Telegram call at all.

On the Python side the per-customer sender exists: `alert_fanout.py` reads the recipients from
`accounts` (one query), skips an account with no linked chat or with that kind switched off, skips
`suspended`/`blocked`/`pendingApproval` accounts, and keeps the old single-chat behaviour as the
fallback when `accounts` cannot be read. Both the scheduled maturity-alert job
(scripts/ledger_maturity_alert.py) and the scraper's yield-alert sender (update_data.py) go through it
and read the stored value before they build or send anything, so a switch that is off means no message
and no "sent" mark. A failure for one account does not stop the others and is not marked as sent.

## Read-only after the grace month (added with patch 3)

A lapsed subscription does not lock the customer out. After `paidUntil` passes the account keeps **full
access for a grace month** (30 days), and the day after that it becomes **read-only**: it may read
everything it owns and change nothing in the ledger.

- The grace is a product rule, not per-customer data: `GRACE_DAYS = 30` in `api/src/accounts.ts`, and
  the sweep and the guard both read it. Nothing is stored per account. `GRACE_DAYS = 0` makes read-only
  start the day `paidUntil` passes.
- State: `readOnly`. `expired` is accepted from older rows and behaves the same.

**The access block.** `account.access` is in `/v1/snapshot` and `/v1/me`, next to `account.state`, and
it is deliberately separate from `writesEnabled`, which answers a different question (the data source is
stale or paused, so nothing may be written right now whatever the subscription says):

```json
"account": {"state": "readOnly", "access": {"mode": "readOnly", "reason": "subscription", "readOnlyFrom": null}}
```

- `mode`: `readWrite` or `readOnly`.
- `reason`: `subscription` when writes are refused for this reason, otherwise `null`.
- `readOnlyFrom`: for a paid account, the first day it would be read-only (`paidUntil` + grace + 1);
  `null` when there is no paid date (his own account) or the account is already read-only.

**The write denial.** `403` with `{"error": {"code": "account_read_only", "message": "انتهى الاشتراك:
التطبيق للقراءة فقط حتى التجديد. تقدر تشوف بياناتك وتصدّرها، لكن مش هتقدر تضيف أو تعدّل."}}`. It is
raised before the request touches the database.

**What a read-only account may still do:** read the snapshot, the bills, the entries, the trash and a
bill's detail; export (CSV and the account JSON); run all three calculators (the previews answer
normally and are not recorded as the last run); mark notifications read; read and change the
notification preferences; list and revoke its devices; sign out; link or test Telegram; accept the
consent notice; and delete its own account. **What it loses:** adding a bill, editing one, confirming a
field, deleting one, restoring one from the trash, and wiping the ledger - every action that changes the
money data.

**The expiry warning** is a notification inside the app, never Telegram: the daily sweep writes one row
(`category: "account"`, title «اشتراكك قارب على الانتهاء», subtitle carrying the date and the read-only
rule) when `paidUntil` is within 7 days, once per subscription period, so a renewal earns a new one.

---

## 5. Ledger

`POST /v1/ledger/preview` — the app's "اشتريت هذا الأذن" confirm card calls this so the numbers it shows are the numbers that will be stored:

```json
{"faceValue": 500000, "yieldRate": 25.13, "tenorDays": 91, "taxRate": 20, "issueDate": "2026-12-10"}
```
→ `{"purchasePrice": 470384.12, "grossReturn": 29615.88, "taxAmount": 5923.18, "netReturn": 23692.70, "totalPayout": 500000, "maturityDate": "2027-03-11", "fees": {"purchase": 12.50, "redemption": 500.00, "custody": 24.93}}`

`POST /v1/ledger/bills` — same body plus `note`. The Worker **recomputes** every derived figure with its own port of the Python calculator; anything the client sends for a derived field is ignored. That keeps one authority for money and stops a tampered client from storing a fantasy profit. The port is tested against the same cases as `tests/test_calculations.py`, and against the app's `calculator_test.dart`, so the three cannot drift apart silently.

Response: `201` with `{"bill": {...}, "snapshot": {...}}`.

**Rules on the numbers the API accepts** (they are enforced on the route, so the app can show the same
sentence before the call instead of after it):

- **A typed amount or nominal** (`faceValue`, and every amount the routes take as an input) must be
  positive, a multiple of **25,000**, and no higher than **1,000,000,000**. A bill is issued in 25,000s,
  and the billion is a sanity bound for a mistyped number, not a product ceiling. A step violation is
  `400 amount_step` and says the rule in Arabic; a value over the bound is `400 amount_above_limit`.
  The step applies to what a caller types: a nominal the API derives from an amount is priced as it is,
  because it is a consequence of a valid amount and not an input of its own.
- **The tax rate is mandatory.** `taxRate` has to be sent with every preview and every create, and it
  must be a number from 0 to 100. There is no default anywhere: nothing falls back to a rate, and a
  caller that leaves it out is refused (row 29). A missing or out-of-range rate is `400 invalid_input`.
- **`yieldRate` and `tenorDays` are positive numbers**, with no upper bound of their own: the arithmetic
  is the calculator's, and the calculator is tested against the same cases as `tests/test_calculations.py`
  and the app's `calculator_test.dart`.

Response: `201` with `{"bill": {...}, "snapshot": {...}}`.

`POST /v1/ledger/bills` also takes an `Idempotency-Key` header, or `idempotencyKey` in the body. Two calls that
carry the same key are one create: the second inserts nothing and answers with the first bill's id, `201`, and the
same body, so a double tap or a retry after a timeout cannot leave two bills. The key is kept per account
(`sql/024`, one live row per account and key); a caller that sends none - the Python side, an older build - keeps
the old behaviour exactly. The create also takes the account's row lock before it counts the 20,000 ceiling, so two
concurrent saves cannot both read 19,999 and both insert.

Every bill row carries a `version`. `PATCH` and `DELETE` must send the version they last saw; a mismatch returns `409 stale_version` and the client re-reads. This is the fix for the two-tab overwrite the adversarial review found.

**The bill number is allocated by the API**, because `tbill_purchases.id` is an integer with no usable default (the Python app numbers its own rows). The insert takes `coalesce(max(id), 0) + 1` under `lock table tbill_purchases in share row exclusive mode`, in the same transaction as the insert: a single statement cannot read the maximum and insert it without two concurrent saves reading the same value under READ COMMITTED, and the lock is the lightest one that still makes writers queue (it does not block reads). Every NOT NULL column is supplied explicitly, including `fees_confirmed = false` and `version = 1`. Bill ids in the path are integers, not uuids: anything that is not a positive integer is a `404 bill_not_found`.

Two database refusals are named rather than hidden behind a generic 500: `23502` becomes `500 db_not_null` with the column in the message and in `column`, and `23505` becomes `409 db_conflict` naming the constraint. A schema mismatch now says which column it is.

`POST /v1/ledger/bills/{id}/confirm` takes `{"field": "actualPurchaseDebit", "value": 470400.00}` — one field at a time, exactly like the current Streamlit buttons, and records it in `confirmedFields`.

`GET /v1/ledger/export` — the whole ledger as a CSV file, `text/csv; charset=utf-8`, with
`Content-Disposition: attachment; filename="bills-YYYY-MM-DD.csv"` and a UTF-8 byte-order mark so Excel
shows the Arabic correctly. Arabic headers, his DD/MM/YYYY dates, plain numbers with no thousands
separators, one line per bill including sold and settled ones, and the status written as
مفتوح / مباع / مستلم. Built on the server on purpose: the wallet block carries twelve fields per bill,
while a real export needs the fees, the actuals and the note, which the app never receives, and one copy
of the formatting rules beats two. A read of the account's own rows, so it needs only the session.

Limits, same as the Python side: note ≤ 500 characters, max 20,000 bills per account.

---

## 6. Data changes this contract needs in Postgres

The tables stay where they are; three things get added:

0. Note for whoever writes the queries: `cbe_t_bills.session_date` is TEXT in **DD/MM/YYYY**, not ISO. The API parses it and every date it returns is ISO `YYYY-MM-DD`. Never sort that column as text.
1. `tbill_purchases` gets `account_id uuid not null` and `version integer not null default 1`, indexed on `(account_id, maturity_date)`. Row-level security is switched on with a policy that only allows rows where `account_id = current_setting('app.account_id')::uuid`. The Worker sets that inside the transaction, so isolation is enforced by the database, not by a `WHERE` clause somebody can forget.
2. New tables: `accounts` (google_sub, email, name, state, paid_until, is_admin, blocked, created_at, session_version, telegram_chat_id, renewal_notified_on), `sessions` (id, account_id, created_at, last_seen_at, user_agent, revoked_at), `access_codes` (account_id, code_hash, issued_at, expires_at, used_at, attempts), `notifications` (account_id, category, title, subtitle, created_at, read_at), `audit_log` (actor, action, target, at).
3. **The Python side has to be updated in the same delivery.** Today `ledger.py` reads `tbill_purchases` with no account filter and `ledger_alerts.yml` sends maturity alerts to one chat id from settings. The moment customers write rows, his Streamlit wallet would list their bills and his alert job would message him about them. Either Streamlit and the alert job filter on his `account_id`, or the API ships first with his account only. This is a build-order constraint, not a nice-to-have.

---

## 7. Decisions I am making in this contract (tell me if you disagree)

- **One snapshot call, not five screens' worth of endpoints.** Fewer round trips on a weak phone, one database wake instead of five, and the client stays dumb.
- **The server computes the money.** The app already mirrors the Python formulas for its two calculators; those stay for the standalone calculator screens, but anything that gets *stored* is computed by the Worker.
- **camelCase JSON** to match the Dart models one-for-one, even though the Postgres columns are snake_case.
- **10-minute freshness** as main decided, with the snapshot cached on the device so a cold open is instant and then refreshes.
- **`/v1/health` never touches the database**, so it answers even when Neon is asleep or suspended. That is how we tell "the API is up, the data is not" apart from "everything is down".

### Readiness: `/v1/health/db`

`GET /v1/health/db` is the one health route that opens a connection. It runs a single statement
(`select 1`) through the same client every handler uses and answers
`200 {"status":"ok","database":"ok","time":"..."}`, or
`503 {"status":"error","database":"unreachable","error":"<error class>","time":"..."}`.

It exists because the post-deploy smoke test only called `/v1/health`, so a Worker deployed with a bad
connection string, a suspended Neon project or a missing migration passed every check. It needs no
token, returns no data, and never includes the connection string or a driver message: only the error's
class name. `api/scripts/smoke.mjs` calls it after every deploy and waits up to 30 seconds for the new
version to answer.

## 8. Not in v1

Share-as-image, tenor comparison screen data, other instruments, Android push, and any admin editing
of a customer's bills (he sees aggregates only). Telegram is not on this list any more: the link, the
webhook, the per-account status and the admin test send are all built and are documented in section 9.

**CSV export: decided, and built.** It is a server route, `GET /v1/ledger/export`, not the app building
a file from `wallet.bills`. The export has to carry the fees, the actuals and the note for every bill,
and the app receives none of those; a client-side export would be a smaller, wrong file. It is available
to the account that owns the bills rather than admin-only, because he uses it to get his own data out.


---

## Status, 11/12/2026 (what is actually built)

Built: `/health`, `/auth/google`, `/auth/code`, `/me`, `/auth/logout`, `/account/delete`,
`/notifications/read`, `/snapshot`
(with the `notifications` and `admin` blocks), `/ledger/preview`, `/ledger/bills` (create),
`PATCH`/`DELETE`/`confirm` on a bill, the admin actions (approve, reject, reissue code, suspend,
resume, subscription, remind), the Telegram link, webhook and test send, the CSV export, and
`GET /admin/audit`, `GET /admin/gate`, `POST /admin/gate`. Every action that could create or
activate a second account is refused server-side while the customer surface is closed, and so is
every request from a customer whose surface is closed (see "The customer surface switch" below).

There is no `/v1/admin/snapshot`: the admin block is part of `GET /v1/snapshot`, and
`POST /v1/admin/refresh` is the same body re-read from the database.

Connection failures: a request whose transaction loses its database connection is retried once **only
when the work is safe to run twice** (reads, and the snapshot's idempotent session touch). A write is
never replayed; it answers `503 db_connection_lost` with an Arabic sentence telling the user to check
the wallet before repeating. The app should treat that code like a transient outage and let the user
retry, not as a validation error.

Three places where the build settled a detail this document left open:

1. `wallet.upcoming` is **nullable**: null when nothing is held. The app must render without it.
2. `wallet.entries` are **structured** (`kind`, `date`, `amount`, `isCredit`, `billId`, `tenorDays`, `faceValue`, `daysLeft`) The client renders the labels and dates; the API does not carry `title` or `subtitle` for ledger movements.
   The bill preview carries `netAfterFees`/`realProfitPercent` and, for the same reason, `netProfitAfterFees`/`profitRatio` with identical values. Admin clients carry `state` and `status`/`detail`. The notifications block carries `lastLoginAt` and `lastLogin`.
3. `notifications` is always an object; `admin` is an object for the admin account and `null` for every
   customer. `AppSnapshot` tolerates a null `admin`, which is the only null either field can be.

The exact JSON for every request and response is in the second half of this document.

---

# The shapes the app reads

Written 11/12/2026 against the built Worker (`api/` in Bills-Calc). Hand this to the app agent.
Everything here is implemented and typechecked; the parts marked **null for now** land in the next
step. Field names are camelCase and match the Dart models, except where noted.

Base URL: `https://bills-calc-api.moha2100cgc.workers.dev/v1`

## Conventions

- All dates are ISO `YYYY-MM-DD` (Cairo calendar), even though the database stores `DD/MM/YYYY`. The API does the conversion; the app never sees `DD/MM/YYYY`.
- All timestamps are RFC 3339 UTC.
- Money is a JSON number in EGP, already rounded to 2 decimals. Yields are numbers with 3 decimals.
- Every error is `{"error": {"code": "...", "message": "..."}}`. `code` is stable and branchable; `message` is a short formal Arabic sentence the app may show as-is.
- Auth: `Authorization: Bearer <sessionToken>` on everything except `/health`, `/health/db`, `/auth/google` and `/telegram/webhook/{secret}` (Telegram's own secret header). `/auth/verify` no longer exists: it was removed before the Worker shipped.
- After any mutation the response contains a fresh `snapshot` in exactly the same shape as `GET /snapshot`, so the app replaces its state and never merges.

## Auth

`POST /auth/google` — body `{"idToken": "<Google ID token>"}`

```json
{
  "sessionToken": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "expiresAt": 1794378000,
  "account": {
    "name": "محمد القطري",
    "email": "m@example.com",
    "isAdmin": true,
    "paidUntil": null,
    "state": "active"
  }
}
```

`expiresAt` is a Unix timestamp (seconds) 7 days out. `state` is one of
`pendingApproval | active | expired | suspended | blocked`. The app decides which screen to show
from `state`, not from the HTTP status: sign-in itself only fails for a blocked account (403
`account_blocked`), an unregistered identity while the single-account guard is on (403
`account_not_provisioned`), or a Google token that does not verify (401 `google_token_*`).

`GET /me` → `{"account": {...same...}, "permissions": {"canWriteLedger": true}}`

`POST /auth/logout` → `{"ok": true}`; body `{"allDevices": true}` also returns `{"sessionVersion": N}` and kills every other session, reviving this device's own row and handing back a fresh token. Body `{"allDevices": true, "keepCurrent": false}` is «sign out everywhere»: every row is revoked, this device's included, nothing is revived, no token comes back and the session cookie is cleared.

## The snapshot

`GET /snapshot` → 200, plus an `ETag` header. Send `If-None-Match` and take a 304 when nothing changed.

```json
{
  "account": {"name": "...", "email": "...", "isAdmin": true, "paidUntil": null, "state": "active"},
  "market": {
    "nextAuction": {"date": "2026-12-13", "lastRecordedDate": "2026-12-10"},
    "totalAuctions": 301,
    "quotes": [
      {"tenor": 91, "yield": 25.13, "change": -0.124, "lastAuctionDate": "2026-12-10", "trend": [24.917, 25.254, 25.13]}
    ]
  },
  "auctionRows": [{"date": "2026-12-10", "tenor": 91, "yield": 25.13, "change": -0.124}],
  "yieldSeries": [{"tenor": 91, "points": [{"date": "2026-09-10", "value": 25.3}]}],
  "wallet": {
    "summary": {"nominal": 750000, "expectedNetProfit": 23046.15},
    "upcoming": {"tenor": 91, "netAmount": 493579.18, "date": "2027-03-11", "daysLeft": 90},
    "entries": [
      {
        "kind": "purchase", "date": "2026-12-10", "amount": -470520.53, "isCredit": false,
        "billId": "8f2c...", "tenorDays": 91, "faceValue": 500000, "daysLeft": 0
      }
    ],
    "bills": [
      {
        "id": "8f2c...", "version": 3, "faceValue": 500000, "tenorDays": 91, "yieldRate": 25.13,
        "taxRate": 20, "issueDate": "2026-12-10", "maturityDate": "2027-03-11",
        "status": "open", "expectedNet": 23046.15, "saleNet": null,
        "actualCreditDate": null, "isHeld": true
      }
    ],
    "dataUpdatedAt": "2026-12-11T10:00:00Z",
    "billsCount": 1
  },
  "notifications": null,
  "admin": null,
  "dataUpdatedAt": "2026-12-11T10:18:33.087Z",
  "dataSource": "live",
  "writesEnabled": true
}
```

Things the app must handle:

- **`wallet.upcoming` is nullable.** It is `null` when nothing is held, and the wallet screen must render without it instead of inventing a maturity.
- **`wallet.entries` are structured, not pre-formatted text.** `kind` is `purchase | maturity | tax | redemptionFee | sale | saleTax`. The Arabic titles and the `DD/MM · amount` subtitles the fixture used are now the app's job (`format.dart` already does dates and thousands). Order: past movements newest first, then future ones soonest first; `daysLeft` is 0 for past entries.
- **`wallet.bills` is the array you edit, sell and delete from.** One entry per bill, with the `version`
  that `PATCH` and `DELETE` must send, the server's own `expectedNet` (fees included: the movements list
  does not carry the purchase and custody fees, so do not compute it in the app), and `status` which is
  exactly `open`, `sold` or `settled`. Never infer sold or settled from a null field: a bill past its
  maturity date that has not been credited is still `open`. `isHeld` is the same question the wallet
  summary asks, and `saleNet`/`actualCreditDate` are there for the detail screen.
- `wallet.summary.nominal` counts bills still held (not sold, money not yet received). `expectedNetProfit` is the sum of the expected net on those same bills.
- **`notifications` is always present** (status, last login, devices, sessions, prefs, unread count and the
  items), and **`admin` is `null` for a customer** and an object for the admin: the pending requests, the
  live code, and one row per client with its state, subscription and code countdown.
- `dataSource` is `"live"`; when the database is unavailable it becomes `"snapshot"`, `writesEnabled` becomes `false`, and the app shows the paused banner with the timestamp. Nothing else changes shape.
- `market.quotes` has one entry per tenor that has data (91/182/273/364; a tenor with no rows is simply absent). `change` is against the previous auction of the same tenor. `trend` is the last 7 auctions, oldest first.

## Ledger

`POST /ledger/preview` — body `{"faceValue": 500000, "yieldRate": 25.13, "tenorDays": 91, "taxRate": 20, "issueDate": "2026-12-10"}`

```json
{
  "issueDate": "2026-12-10",
  "tenorDays": 91,
  "maturityDate": "2027-03-11",
  "purchasePrice": 470520.53,
  "grossReturn": 29479.47,
  "taxAmount": 5895.89,
  "netReturn": 23583.57,
  "totalPayout": 500000,
  "realProfitPercent": 5.01,
  "fees": {"purchase": 12.5, "redemption": 500, "custody": 24.93},
  "netAfterFees": 23046.15
}
```

The confirm card ("اشتريت هذا الأذن") calls this, so the numbers it shows are the numbers that get
stored. The app does not send a purchase price.

`POST /ledger/bills` — same body plus `"note": "..."` (≤ 500 characters, optional).
→ `201 {"bill": {"id": "...", ...the preview fields...}, "snapshot": {...}}`

`PATCH /ledger/bills/{id}` — body carries `version` plus any of:
`issueDate, note, actualPurchaseDebitDate, actualPurchaseDebit, actualCreditDate, actualProceeds, actualTaxDebit, actualFees, soldOn, salePrice, saleTax, saleNet`.
Changing `issueDate` recomputes the maturity date server-side.
→ `200 {"snapshot": {...}}`. A version that is not the current one → `409 stale_version`; the app
re-reads and retries with the new version.

`POST /ledger/bills/{id}/confirm` — body `{"field": "tax", "value": 6000, "version": 3}`.
`field` is one of `purchase_debit_date | purchase_debit | credit_date | proceeds | tax | fees`
(the same six buttons the Streamlit ledger has).
→ `200 {"snapshot": {...}}`

`DELETE /ledger/bills/{id}?version=3` → `200 {"snapshot": {...}}`

`GET /ledger/export` → `200 text/csv; charset=utf-8`, `Content-Disposition: attachment;
filename="bills-YYYY-MM-DD.csv"`, UTF-8 byte-order mark. Arabic headers, `DD/MM/YYYY` dates, plain
numbers, one line per bill (sold and settled included), status as مفتوح / مباع / مستلم. The app should
save the bytes it gets; it does not build the file. Columns, in order: رقم الأذن، تاريخ الشراء،
الاسمية، العائد %، المدة (يوم)، تاريخ الإصدار، تاريخ الاستحقاق، سعر الشراء، الربح المتوقع، الضريبة،
عمولة الشراء، عمولة الاسترداد، عمولة الحفظ، الحالة، تاريخ البيع، سعر البيع، ضريبة البيع، صافي البيع،
المتحصل الفعلي، تاريخ الاستحقاق الفعلي، ملاحظة، رقم النسخة.

## Error codes the app should branch on

| code | status | meaning |
|---|---|---|
| `session_missing` / `session_invalid` / `session_expired` | 401 | sign in again |
| `session_revoked` | 401 | logged out everywhere or suspended: sign in again |
| `account_pending` | 403 | waiting for approval: show the code screen |
| `account_read_only` | 403 | read-only: show the data, offer renewal, refuse the edit |
| `account_suspended` / `account_blocked` | 403 | lock screen |
| `stale_version` | 409 | re-read, then retry |
| `bill_not_found` | 404 | drop it from the list |
| `invalid_input` | 400 | show `message` under the field |
| `note_too_long` | 400 | 500 characters |

## Still to come (do not build against these yet)

- `/ledger/bills/{id}` single-bill read: the snapshot already carries every bill, so this is only for a deep link.

---

# Added in step (c): notifications, admin, and the code flow

## `notifications` block (no longer null)

```json
{
  "telegramStatus": "متوقف",
  "lastLoginAt": "2026-12-10T19:12:00Z",
  "lastLogin": "21:12",
  "devicesCount": 2,
  "sessionsCount": 2,
  "sessionLifetimeDays": 7,
  "prefs": {"market": true, "maturity": true},
  "unreadCount": 1,
  "items": [
    {"category": "security", "title": "دخول جديد من جهاز مختلف", "subtitle": "...", "tone": "unread", "createdAt": "2026-12-10T19:12:00Z"}
  ]
}
```

- `category` is `security | market | maturity | account`; `tone` is `unread | read`.
- `title` and `subtitle` are stored text written by whoever raised the notification (the alert
  workflows, a login). The app renders them as they are.
- `lastLoginAt` is the login before the current one, as an ISO timestamp; the app formats it. It is
  `null` on a first login.
- `devicesCount` counts the distinct devices behind the sessions that are still valid;
  `sessionsCount` counts the live sign-ins themselves. `sessionLifetimeDays` is how long one lasts, so
  the screen can say it without hard-coding 7.
- `prefs` is the same pair `GET /v1/account/notifications/prefs` returns, so the switches render from
  the snapshot. `lastLogin` is the legacy display string of `lastLoginAt`.
- There is no `phoneAlertsEnabled`: it used to be sent as a constant `false` with no server-side fact
  behind it, so it is absent rather than always lying. A client that decodes a missing key as `false`
  sees what it saw before.

## `admin` block (null for everyone but him)

```json
{
  "pendingRequests": [{"accountId": "...", "clientName": "...", "requestedAt": "2026-12-10T09:41:00Z"}],
  "code": {"clientName": "...", "issuedAt": "...", "expiresAt": "..."},
  "clients": [
    {
      "accountId": "...", "name": "محمد القطري", "email": "m@example.com", "state": "active",
      "status": "active", "detail": "أدمن · 750,000 اسمي", "isAdmin": true, "isMe": true,
      "paidUntil": null, "paidDaysLeft": null, "codeExpiresAt": null, "codeDaysLeft": null,
      "billsCount": 2, "nominal": 750000, "canSuspend": false
    }
  ]
}
```

- `status` is the older three-value vocabulary (`active`, `codeIssued`, `suspended`) and `state` is
  the truth; `detail` is the one-line summary the panel renders, and `paidDaysLeft`/`codeDaysLeft`
  are the countdowns so the app does not subtract timestamps on its own clock.
- `code` is `null` when nothing is outstanding. **It never contains the digits**: the plain code is
  returned once, by the call that issued it, and only its hash is stored. The app shows the code on
  the screen that generated it and shows "••••••" everywhere else.
- `clients` carries totals only (`billsCount`, `nominal`), never another customer's bills. That is his
  rule, and it is enforced in the database by a function that can only return aggregates.
- `state` is the raw account state; map it to the app's `ClientStatus` yourself
  (`active` → active, `suspended` → suspended, `pendingApproval` → code issued/pending,
  `expired` → expired, `blocked` → blocked).

## Code flow

`POST /auth/code` — body `{"code": "482913"}` (a session from a pending sign-in is required).
→ `200 {"account": {...}, "snapshot": {...}}`. Errors: `code_malformed` (400), `code_invalid` (400,
with the attempts left in `message`), `too_many_attempts` (429, after the fifth wrong guess),
`code_expired` (400), `code_used` (400), `code_revoked` (400), `code_missing` (400),
`already_active` (400, only for an account that is active with time left), `code_has_no_grant` (409,
a code issued before 030: it carries no length, so it cannot grant one - reissue it).

A successful claim extends the subscription by the grant stored on the code:
`paid_until = greatest(coalesce(paid_until, today), today) + grant_days`, and the account becomes
active. An account whose grace month has ended (`readOnly`) may claim; an active one may not.

`POST /admin/requests/{accountId}/approve` body `{"grantDays": 90, "ttlHours": 24}` →
`200 {"accountId": "...", "code": "482913", "ttlHours": 24, "grantDays": 90, "expiresAt": "..."}`
`POST /admin/requests/{accountId}/reject` → `200 {"ok": true}`
`POST /admin/accounts/{accountId}/code` body `{"grantDays": 90, "ttlHours": 72}` →
`200 {"accountId": "...", "code": "...", "ttlHours": 72, "grantDays": 90, "expiresAt": "..."}`
`POST /admin/accounts/{accountId}/suspend` → `200 {"ok": true}`
`POST /admin/accounts/{accountId}/resume` → `200 {"ok": true}`
`PATCH /admin/accounts/{accountId}/subscription` body `{"paidUntil": "2027-03-01"}` → `200 {"ok": true, "paidUntil": "2027-03-01"}`
`POST /admin/accounts/{accountId}/remind` → `200 {"ok": true, "messageId": …}`. It sends the account's
subscription date to its linked chat: `409 telegram_not_linked` when that account has no chat, and
`503` when the Worker has no bot token. Nothing is sent in either case.

**While the customer surface is closed, `approve`, `code`, `resume` and a subscription change for
another account return `403 multi_account_disabled` on purpose.** The app renders that as
"الحسابات الإضافية متوقفة في هذا الإصدار" rather than as an error. Every other admin action works
with the surface closed, against his own account.

## The customer surface switch

One row decides whether customers can use the product: `app_settings.multi_account_enabled`
(sql/039). It ships `'0'`, and only a row that says `'1'` opens anything.

- `GET /v1/admin/gate` → `200 {"open", "source", "updatedAt", "updatedBy", "brake", "customers",
  "activeCustomers", "pendingRequests", "effect"}`. `source` is `row`, `missing`, `unreadable` or
  `brake`, so the panel can say *why* it is closed instead of only that it is.
- `POST /v1/admin/gate` body `{"open": true}` or `{"open": false}` → the same shape. Admin only, one
  audit row (`gate_opened` / `gate_closed`), and the admin's cached snapshot is dropped so the panel
  redraws at once. `409 gate_brake_closed` when `MULTI_ACCOUNT_ENABLED` is `"0"` in the deployment:
  the brake wins, and the route says so instead of writing a row that would never take effect.

What "closed" means, exactly:

- a sign-in from any identity but the admin is refused with `403 multi_account_disabled`, and no
  account row is created for a stranger;
- a customer holding a valid session is refused on their **next request** with the same code. Their
  rows are untouched: closing the switch is not a deletion and not a suspension;
- sign-out is exempt, so a locked-out customer can always end the session they hold;
- the admin's own account is never gated.

Turning it back on needs nothing but the other call: the session the customer still holds works
again, unless its seven days ran out while the surface was shut. Nothing is redeployed either way.

The same switch can be moved by hand in the Neon SQL editor:

```sql
update app_settings set value = '1', updated_at = now() where key = 'multi_account_enabled';
```

`MULTI_ACCOUNT_ENABLED` in `wrangler.jsonc` is the brake, not the switch: it ships `"1"`, and setting
it to `"0"` forces the gate shut whatever the row says (that one needs a deploy, and it is the stop
for a database that has gone wrong).

---

# Added after review: account deletion, read-marking, and the setup hint

`POST /account/delete` — body `{"confirm": "DELETE"}` → `200 {"ok": true}`. Permanent, immediate:
the account row goes and the bills, sessions, codes and notifications go with it. His admin account
cannot be deleted this way (`400 cannot_delete_admin`).

`POST /notifications/read` — body `{"ids": ["..."]}` or no body at all for everything →
`200 {"ok": true, "marked": 2}`.

`POST /auth/google` while the deployment is not configured yet (`ADMIN_GOOGLE_SUB` empty): the
refusal carries the caller's own subject id, so the first sign-in doubles as setup:

```json
{"error": {"code": "account_not_provisioned", "message": "..."}, "sub": "1029384756..."}
```

Once `ADMIN_GOOGLE_SUB` is set, the same refusal carries only the message. The app shows `message`
as-is and does nothing special with `sub`.

`POST /auth/verify` no longer exists (404). It was a build-time probe and it has been removed.

# Added in the final delivery: bills array, CSV export, admin buttons, countdowns

- **`wallet.bills`** — one entry per bill, described in the snapshot section above. `status` is
  `open | sold | settled`, decided on the server; `version` is what `PATCH` and `DELETE` send;
  `expectedNet` is the server's number, fees included.
- **`GET /ledger/export`** — the CSV, described under Ledger above. Save the bytes; do not build the file
  in the app.
- **`POST /admin/refresh`** — «تحديث سريع». Returns exactly the `GET /snapshot` body, always `200` with a
  body and never a `304`, re-read from the database. It scrapes nothing.
- **`POST /admin/scrape`** — starts the full scrape, which runs on GitHub Actions because the Worker
  cannot scrape CBE. Answers `200 {"ok": true, "status": "accepted" | "alreadyRunning", "runId",
  "runUrl", "message"}`, and `{"force": true}` dispatches even while a run is in flight. Failures are
  honest and never a fake success: `503 scrape_not_configured` (the Worker has no GitHub token yet),
  `502 scrape_unauthorized`, `502 scrape_workflow_missing`, `502 scrape_failed`. Show `message` as it is.
- **`POST /admin/accounts/{id}/code`** takes `{"grantDays": 90, "ttlHours": 168}`.
  `grantDays` is **required** and is how long claiming the code pays for: exactly 30, 90 or 365, and
  nothing else - a missing or other value is refused with `grant_days_required` / `grant_days_invalid`
  rather than defaulted, because the length is his decision. `ttlHours` is how long the code itself
  stays valid: default 24, bounded 1 hour to 1 year (8760 hours). The screen's choices are 24 (1 day),
  168 (1 week), 720 (1 month), 2160 (3 months), 4320 (6 months), 8760 (1 year). The response carries
  `ttlHours`, `grantDays`, `expiresAt`, `daysLeft`, `hoursLeft` and a ready `validUntil` string.
- **`POST /admin/requests/{id}/approve`** takes the same body, and the grant is why: approving issues
  the account's first code, and an activated account is never left without a `paid_until`.
- **`notifications.devicesCount` is distinct devices**, not sign-ins: distinct user agents among valid
  sessions. `sessionsCount` is the number of valid sessions, `sessionLifetimeDays` is 7, and
  `lastLoginAt` is the previous sign-in (ISO) with `lastLogin` as the ready Arabic clock string.
- **Countdowns, computed server-side** so the app never subtracts timestamps: `account.paidDaysLeft`,
  `admin.code.daysLeft` / `hoursLeft`, and per client `paidDaysLeft`, `codeExpiresAt`, `codeDaysLeft`.
- **`admin.clients[].email`** — the client page shows it.
