# Bills-Calc API contract, v1

For the Flutter app (`Al-QaTari/Bills-Calc-App`) and the new Worker API.
Written 11/12/2026. Status: proposal, nothing built yet.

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

Account states: `pendingApproval` → (he approves + customer enters the one-day code) → `active` → `expired` (paidUntil passed) / `suspended` (manual) / `blocked` (email blocked).
A pending account can only call `/v1/auth/code`, `/v1/me`, `/v1/auth/logout`. An expired or suspended account can read nothing and write nothing: the app shows the lock screen.

Errors:

```json
{"error": {"code": "code_invalid", "message": "الكود غير صحيح أو منتهي الصلاحية."}}
```

`code` is a stable machine string the client can branch on. `message` is a short formal Arabic sentence the client may show as-is. HTTP status carries the class: 400 bad input, 401 no/expired session, 403 not allowed (state, role), 404 missing, 409 conflict (stale version, code already used), 429 rate limited, 503 database unavailable.

---

## 3. Endpoints

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/v1/health` | anyone | liveness, no database touch |
| POST | `/v1/auth/google` | anyone | exchange Google ID token for a session |
| POST | `/v1/auth/code` | pending account | claim the one-day code, activate |
| POST | `/v1/auth/logout` | any session | `{"allDevices": true}` bumps sessionVersion |
| GET | `/v1/me` | any session | account + permissions, no snapshot |
| GET | `/v1/snapshot` | active account | everything the app renders |
| POST | `/v1/ledger/preview` | active account | compute a bill without saving |
| POST | `/v1/ledger/bills` | active account | save a bill |
| PATCH | `/v1/ledger/bills/{id}` | active account | edit dates/note/actuals, needs `version` |
| POST | `/v1/ledger/bills/{id}/confirm` | active account | confirm one field from the bank statement |
| DELETE | `/v1/ledger/bills/{id}` | active account | delete, needs `version` |
| POST | `/v1/account/delete` | active account | permanent self-delete, requires `{"confirm": "DELETE"}` |
| POST | `/v1/telegram/link` | active account | returns a one-time deep-link code (phase 2) |
| POST | `/v1/telegram/webhook` | Telegram | bot updates, secret-token header (phase 2) |
| GET | `/v1/admin/snapshot` | admin | same as `/v1/snapshot` plus the admin block |
| POST | `/v1/admin/requests/{accountId}/approve` | admin | approve + issue the one-day code |
| POST | `/v1/admin/requests/{accountId}/reject` | admin | reject a pending signup |
| POST | `/v1/admin/accounts/{accountId}/code` | admin | reissue a code (revokes the old one) |
| POST | `/v1/admin/accounts/{accountId}/suspend` | admin | suspend, bumps sessionVersion |
| POST | `/v1/admin/accounts/{accountId}/resume` | admin | lift a suspension |
| PATCH | `/v1/admin/accounts/{accountId}/subscription` | admin | `{"paidUntil": "2027-03-01"}` |
| POST | `/v1/admin/accounts/{accountId}/remind` | admin | send the renewal reminder now |

The admin block is only ever populated for his account; for everyone else `admin` is `null`.

---

## 4. The snapshot

`GET /v1/snapshot` → 200. Trimmed example; the field names are the contract:

```json
{
  "account": {"name": "محمد القطري", "email": "m@example.com", "isAdmin": true, "paidUntil": "2027-01-01", "state": "active"},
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
    "entries": [{"title": "شراء إذن 91 يومًا", "subtitle": "09/11/2026 · 500,000 اسمي", "amount": -470384, "isCredit": false}],
    "dataUpdatedAt": "2026-12-11T07:00:00Z"
  },
  "notifications": {
    "telegramStatus": "متوقف", "lastLogin": "9:12 مساءً", "devicesCount": 2,
    "phoneAlertsEnabled": false, "unreadCount": 2,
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
- `notifications`: login events, yield alerts sent, maturity alerts for this account's bills. `tone` is `unread`/`read`.
- `dataSource` is `"live"`, or `"snapshot"` when the database is unavailable and the Worker is serving its last cached market copy. With `"snapshot"`, `writesEnabled` is `false` and the app shows the stale banner with the timestamp. The ledger then comes from the app's own last copy.

Conditional reads: the response carries `ETag`, computed over the account id and the body, so a 304
can only confirm a copy issued to the same account.

Caching: every response is `Cache-Control: private, no-store, max-age=0` with `Vary: Origin,
Authorization`. Nothing is cacheable at the edge, because every payload here is either per-account or
carries an account id in its body. The public market feed stays a static file on GitHub Pages.

---

## 5. Ledger

`POST /v1/ledger/preview` — the app's "اشتريت هذا الأذن" confirm card calls this so the numbers it shows are the numbers that will be stored:

```json
{"faceValue": 500000, "yieldRate": 25.13, "tenorDays": 91, "taxRate": 20, "issueDate": "2026-12-10"}
```
→ `{"purchasePrice": 470384.12, "grossReturn": 29615.88, "taxAmount": 5923.18, "netReturn": 23692.70, "totalPayout": 500000, "maturityDate": "2027-03-11", "fees": {"purchase": 12.50, "redemption": 500.00, "custody": 24.93}}`

`POST /v1/ledger/bills` — same body plus `note`. The Worker **recomputes** every derived figure with its own port of the Python calculator; anything the client sends for a derived field is ignored. That keeps one authority for money and stops a tampered client from storing a fantasy profit. The port is tested against the same cases as `tests/test_calculations.py`, and against the app's `calculator_test.dart`, so the three cannot drift apart silently.

Response: `201` with `{"bill": {...}, "snapshot": {...}}`.

Every bill row carries a `version`. `PATCH` and `DELETE` must send the version they last saw; a mismatch returns `409 stale_version` and the client re-reads. This is the fix for the two-tab overwrite the adversarial review found.

`POST /v1/ledger/bills/{id}/confirm` takes `{"field": "actualPurchaseDebit", "value": 470400.00}` — one field at a time, exactly like the current Streamlit buttons, and records it in `confirmedFields`.

Limits, same as the Python side: note ≤ 500 characters, max 20,000 bills per account.

---

## 6. Data changes this contract needs in Postgres

The tables stay where they are; three things get added:

0. Note for whoever writes the queries: `cbe_t_bills.session_date` is TEXT in **DD/MM/YYYY**, not ISO. The API parses it and every date it returns is ISO `YYYY-MM-DD`. Never sort that column as text.
1. `tbill_purchases` gets `account_id uuid not null` and `version integer not null default 1`, indexed on `(account_id, maturity_date)`. Row-level security is switched on with a policy that only allows rows where `account_id = current_setting('app.account_id')::uuid`. The Worker sets that inside the transaction, so isolation is enforced by the database, not by a `WHERE` clause somebody can forget.
2. New tables: `accounts` (google_sub, email, name, state, paid_until, is_admin, blocked, created_at, session_version, telegram_chat_id, renewal_notified_on), `sessions` (id, account_id, created_at, last_seen_at, user_agent), `access_codes` (account_id, code_hash, issued_at, expires_at, used_at, attempts), `notifications` (account_id, category, title, subtitle, created_at, read_at), `audit_log` (actor, action, target, at).
3. **The Python side has to be updated in the same delivery.** Today `ledger.py` reads `tbill_purchases` with no account filter and `ledger_alerts.yml` sends maturity alerts to one chat id from settings. The moment customers write rows, his Streamlit wallet would list their bills and his alert job would message him about them. Either Streamlit and the alert job filter on his `account_id`, or the API ships first with his account only. This is a build-order constraint, not a nice-to-have.

---

## 7. Decisions I am making in this contract (tell me if you disagree)

- **One snapshot call, not five screens' worth of endpoints.** Fewer round trips on a weak phone, one database wake instead of five, and the client stays dumb.
- **The server computes the money.** The app already mirrors the Python formulas for its two calculators; those stay for the standalone calculator screens, but anything that gets *stored* is computed by the Worker.
- **camelCase JSON** to match the Dart models one-for-one, even though the Postgres columns are snake_case.
- **10-minute freshness** as main decided, with the snapshot cached on the device so a cold open is instant and then refreshes.
- **`/v1/health` never touches the database**, so it answers even when Neon is asleep or suspended. That is how we tell "the API is up, the data is not" apart from "everything is down".

## 8. Not in v1

CSV export (admin only, later), share-as-image, tenor comparison screen data, other instruments, Android push, Telegram (phase 2), and any admin editing of a customer's bills (he sees aggregates only).


---

## Status, 11/12/2026 (what is actually built)

Built: `/health`, `/auth/google`, `/auth/code`, `/me`, `/auth/logout`, `/account/delete`,
`/notifications/read`, `/snapshot`
(with the `notifications` and `admin` blocks), `/ledger/preview`, `/ledger/bills` (create),
`PATCH`/`DELETE`/`confirm` on a bill, and the admin actions (approve, reject, reissue code, suspend,
resume, subscription). The two actions that could create or activate a second account are refused
server-side while `MULTI_ACCOUNT_ENABLED` is `"0"`.
Not built yet: the Telegram link and webhook, `/admin/accounts/{id}/remind` (501), CSV export.

Connection failures: a request whose transaction loses its database connection is retried once **only
when the work is safe to run twice** (reads, and the snapshot's idempotent session touch). A write is
never replayed; it answers `503 db_connection_lost` with an Arabic sentence telling the user to check
the wallet before repeating. The app should treat that code like a transient outage and let the user
retry, not as a validation error.

Three places where the build settled a detail this document left open:

1. `wallet.upcoming` is **nullable**: null when nothing is held. The app must render without it.
2. `wallet.entries` are **structured** (`kind`, `date`, `amount`, `isCredit`, `billId`, `tenorDays`, `faceValue`, `daysLeft`) **and** also carry `title` and `subtitle` strings rendered from the same data, for the older client. Both are always present; the app may use either.
   The bill preview carries `netAfterFees`/`realProfitPercent` and, for the same reason, `netProfitAfterFees`/`profitRatio` with identical values. Admin clients carry `state` and `status`/`detail`. The notifications block carries `lastLoginAt` and `lastLogin`.
3. `notifications` and `admin` are `null` until the next step, so `AppSnapshot` must tolerate both being null.

The exact JSON for every request and response is in `bills-calc-api-shapes-v1.md`.
