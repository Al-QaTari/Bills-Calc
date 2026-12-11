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
| `POST /v1/auth/code` | 501 on purpose: the code flow lands with the ledger work |
| `POST /v1/auth/verify` | build-time probe, only when `DEBUG_VERIFY=1` |

`src/market.ts` is written and tested but not routed yet: it builds the market block, the auction
rows and the yield series from `cbe_t_bills`, with the next-auction rule copied from
`ui/home_page.py` so the app and the Streamlit page cannot disagree.

One thing it handles that is easy to get wrong: `cbe_t_bills.session_date` is TEXT in **DD/MM/YYYY**,
not ISO. Sorted as text, 10/12/2026 comes before 06/12/2026. The module parses it
(`parseSessionDate`) and returns ISO dates, which is what the contract and the app use.

## Run it locally

```bash
cd api
npm install
npm run typecheck   # tsc --noEmit
npm test            # 46 tests, no network, no database
npm run dev         # local Workers runtime on http://127.0.0.1:8787
```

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
   - `ADMIN_GOOGLE_SUB`: his Google subject id. To get it: set the variable `DEBUG_VERIFY` to `1`,
     deploy, sign in once, read `sub` from `POST /v1/auth/verify`, then set it back to `0`.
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
api/src/market.ts       market block from cbe_t_bills (not routed yet)
api/src/handlers/       health, auth
api/test/               46 tests: session, google, guard, router, market
api/sql/                migrations
```
