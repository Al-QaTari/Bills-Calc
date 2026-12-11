# Bills-Calc API: settled shapes for the Flutter side (v1)

Written 11/12/2026 against the built Worker (`api/` in Bills-Calc). Hand this to the app agent.
Everything here is implemented and typechecked; the parts marked **null for now** land in the next
step. Field names are camelCase and match the Dart models, except where noted.

Base URL: `https://bills-calc-api.moha2100cgc.workers.dev/v1`

## Conventions

- All dates are ISO `YYYY-MM-DD` (Cairo calendar), even though the database stores `DD/MM/YYYY`. The API does the conversion; the app never sees `DD/MM/YYYY`.
- All timestamps are RFC 3339 UTC.
- Money is a JSON number in EGP, already rounded to 2 decimals. Yields are numbers with 3 decimals.
- Every error is `{"error": {"code": "...", "message": "..."}}`. `code` is stable and branchable; `message` is a short formal Arabic sentence the app may show as-is.
- Auth: `Authorization: Bearer <sessionToken>` on everything except `/health`, `/auth/google` and `/auth/verify`.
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

`POST /auth/logout` → `{"ok": true}`; body `{"allDevices": true}` also returns `{"sessionVersion": N}` and kills every other session.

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
- **`wallet.entries` are structured, not pre-formatted text.** `kind` is `purchase | maturity | tax | redemptionFee`. The Arabic titles and the `DD/MM · amount` subtitles the fixture used are now the app's job (`format.dart` already does dates and thousands). Order: past movements newest first, then future ones soonest first; `daysLeft` is 0 for past entries.
- **`wallet.bills` is the array you edit, sell and delete from.** One entry per bill, with the `version`
  that `PATCH` and `DELETE` must send, the server's own `expectedNet` (fees included: the movements list
  does not carry the purchase and custody fees, so do not compute it in the app), and `status` which is
  exactly `open`, `sold` or `settled`. Never infer sold or settled from a null field: a bill past its
  maturity date that has not been credited is still `open`. `isHeld` is the same question the wallet
  summary asks, and `saleNet`/`actualCreditDate` are there for the detail screen.
- `wallet.summary.nominal` counts bills still held (not sold, money not yet received). `expectedNetProfit` is the sum of the expected net on those same bills.
- **`notifications` and `admin` are `null` for now** and land in the next step. `AppSnapshot` must tolerate both being null.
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
| `subscription_expired` | 403 | lock screen, keep data visible if cached |
| `account_suspended` / `account_blocked` | 403 | lock screen |
| `stale_version` | 409 | re-read, then retry |
| `bill_not_found` | 404 | drop it from the list |
| `invalid_input` | 400 | show `message` under the field |
| `note_too_long` | 400 | 500 characters |
| `not_implemented` | 501 | the code flow, until step (c) |

## Still to come (do not build against these yet)

- `POST /auth/code` and the invite flow (501 today).
- `notifications` and `admin` blocks of the snapshot.
- `/ledger/bills/{id}` single-bill read: the snapshot already carries every bill, so this is only for a deep link.

---

# Added in step (c): notifications, admin, and the code flow

## `notifications` block (no longer null)

```json
{
  "telegramStatus": "متوقف",
  "lastLoginAt": "2026-12-10T19:12:00Z",
  "devicesCount": 2,
  "phoneAlertsEnabled": false,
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
- `devicesCount` counts sessions seen in the last 7 days.
- `phoneAlertsEnabled` is `false` until push exists; do not build a toggle for it yet.

## `admin` block (null for everyone but him)

```json
{
  "pendingRequests": [{"accountId": "...", "clientName": "...", "requestedAt": "2026-12-10T09:41:00Z"}],
  "code": {"clientName": "...", "issuedAt": "...", "expiresAt": "..."},
  "clients": [
    {
      "accountId": "...", "name": "محمد القطري", "state": "active", "isAdmin": true, "isMe": true,
      "paidUntil": null, "billsCount": 2, "nominal": 750000, "canSuspend": false
    }
  ]
}
```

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
`already_active` (400).

`POST /admin/requests/{accountId}/approve` → `200 {"accountId": "...", "code": "482913", "expiresAt": "..."}`
`POST /admin/requests/{accountId}/reject` → `200 {"ok": true}`
`POST /admin/accounts/{accountId}/code` → `200 {"accountId": "...", "code": "...", "expiresAt": "..."}`
`POST /admin/accounts/{accountId}/suspend` → `200 {"ok": true}`
`POST /admin/accounts/{accountId}/resume` → `200 {"ok": true}`
`PATCH /admin/accounts/{accountId}/subscription` body `{"paidUntil": "2027-03-01"}` → `200 {"ok": true, "paidUntil": "2027-03-01"}`
`POST /admin/accounts/{accountId}/remind` → `501 not_implemented` (Telegram is phase 2)

**While `MULTI_ACCOUNT_ENABLED` is `"0"`, `approve` and `code` return `403 multi_account_disabled` on
purpose.** The admin screen must render that as "الحسابات الإضافية متوقفة في هذا الإصدار" rather than
as an error. Every other admin action works today, against his single account.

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
- **`POST /admin/accounts/{id}/code`** takes `{"ttlHours": 168}`: default 24, bounded 1 hour to 1 year
  (8760 hours). The screen's choices are 24 (1 day), 168 (1 week), 720 (1 month), 2160 (3 months),
  4320 (6 months), 8760 (1 year). The response carries `ttlHours`, `expiresAt`, `daysLeft`, `hoursLeft`
  and a ready `validUntil` string.
- **`notifications.devicesCount` is distinct devices**, not sign-ins: distinct user agents among valid
  sessions. `sessionsCount` is the number of valid sessions, `sessionLifetimeDays` is 7, and
  `lastLoginAt` is the previous sign-in (ISO) with `lastLogin` as the ready Arabic clock string.
- **Countdowns, computed server-side** so the app never subtracts timestamps: `account.paidDaysLeft`,
  `admin.code.daysLeft` / `hoursLeft`, and per client `paidDaysLeft`, `codeExpiresAt`, `codeDaysLeft`.
- **`admin.clients[].email`** — the client page shows it.
