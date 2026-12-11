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
| `POST /v1/ledger/bills` | done: create, computed server-side, returns the new snapshot |
| `PATCH /v1/ledger/bills/{id}` | done: version-checked, no silent overwrite |
| `POST /v1/ledger/bills/{id}/confirm` | done: one statement field at a time |
| `DELETE /v1/ledger/bills/{id}` | done: version-checked |
| `POST /v1/auth/code` | done: claims the one-day code, five wrong guesses burn it |
| `GET /v1/snapshot` (admin block) | done for him: pending requests, the live code, customers as totals only |
| `POST /v1/admin/requests/{id}/approve` | built, refused while `MULTI_ACCOUNT_ENABLED` is `"0"` |
| `POST /v1/admin/accounts/{id}/code` | built, same refusal |
| `POST /v1/admin/accounts/{id}/suspend|resume` | done |
| `PATCH /v1/admin/accounts/{id}/subscription` | done |
| `POST /v1/admin/accounts/{id}/remind` | 501: Telegram is phase 2 |
| `POST /v1/account/delete` | done: permanent self-delete, `DELETE` in the body to confirm |
| `POST /v1/notifications/read` | done: mark one, several or all as read |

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
npm test            # 116 tests, no network, no database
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

## The single-account guard

`MULTI_ACCOUNT_ENABLED` ships as `"0"`. With that value `mayCreateAccount()` refuses every
identity except `ADMIN_GOOGLE_SUB`, and `assertMultiAccountEnabled()` refuses every admin action
that could create or activate a second account. A stranger with a perfectly valid Google token
gets 403 and no row is created. It flips to `"1"` only when the Python side filters by
`account_id` and the maturity alerts send per account.

## Deploy checklist (this path: two repo secrets, then push)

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
api/test/               116 tests: session, google, guard, codes, cache, db, router, market, money, ledger view, format
api/sql/                migrations
```
