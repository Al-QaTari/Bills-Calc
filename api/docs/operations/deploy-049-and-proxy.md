# Deploying 049 (snapshot generation)

This release adds `api/sql/049_snapshot_generation.sql` and a parity check for the two
copies of the Pages proxy. Neither refuses a request in production, and neither depends on
the other's release.

## Why an order is needed at all

- The migrations are applied **by hand** in the Neon console. There is no node on the
  machine that applies them, and `deploy-api.yml` does not run them. So a Worker that
  reads `snapshot_generation` can be live before the table exists.
  `.github/workflows/checks.yml` (وظيفة `check`) now reports both directions of that drift once
  a day: a file in `api/sql` the ledger has not recorded, and an object a migration
  creates that the database does not have.

## The order

1. **Apply 049 in Neon.** Paste `api/docs/operations/apply-049-neon.sql` into the SQL
   Editor: it is the migration and its ledger row in one transaction, with a guard that
   raises instead of overwriting a different checksum already recorded for 049.
   Verify: `select count(*) from snapshot_generation;` answers `0`, not an error.
2. **Deploy the API** (`deploy-api.yml`, on the push). Safe before the migration: without
   the table the snapshot is built from the database and nothing is cached, and a write
   still commits (see the table below).

Nothing about the proxy is part of this order. The proxy copy lives in `Bills-Calc-App`,
this repository cannot deploy it, and nothing in this release changes its behaviour.

## What happens when the migration has not run

| Situation | What happens |
| --- | --- |
| New Worker, database without 049 | The snapshot is built from the database and **nothing is cached**; a write still commits and logs `snapshot_generation_missing`. No 500. |
| New Worker, database with 049 | The counter is read and moved inside the write's transaction; the cache is keyed by it. |
| New Worker, a bump that fails while the table exists | The write **fails with it**. Only the structure being absent is forgiven - a commit without its bump is exactly the stale snapshot this change removes. |

The first row is why the migration does not have to be atomic with the deploy. It is still
applied first: without the counter there is no cache, and a deploy that leaves the cache
off is a slow deploy, not a wrong one.

## Verifying after the deploy

```bash
curl -s https://<worker>/v1/health            # 200 {"status":"ok"}
curl -s https://<worker>/v1/health/db         # 200 {"database":"ok"}
```

- `curl -sI https://<worker>/v1/snapshot` with a session: `x-cache: MISS` on the first
  call, `HIT` on the second.
- In Neon: `select account_id, version, bumped_at from snapshot_generation order by bumped_at desc limit 5;`
  A write (flip a notification switch in the app) must move `version` by one.

## Rollback

- **API**: redeploy the previous Worker. It does not read `snapshot_generation`, so this
  release's change becomes inert.
- **049**: dropping `snapshot_generation` is safe but unnecessary - it holds a counter and
  no customer data - and the API serves without it.

## Parity between the two proxy copies

The app ships a byte-for-byte copy of `web-proxy/functions/v1/[[path]].js`, and nothing in
either repository proves they are the same file unless the two are compared. That is what
`api/scripts/proxy-parity.mjs` does:

```bash
node api/scripts/proxy-parity.mjs --other /path/to/Bills-Calc-App/web-proxy/functions/v1/[[path]].js
```

It reads both files, compares the bytes (line endings normalised, because the file is
checked out with CRLF on Windows) and the `PROXY_VERSION` each declares, and exits 1 on
any difference. The digest in `web-proxy/functions/v1/PROXY.sha256` answers a different
question - is the file here the file that was reviewed - and it cannot answer this one,
because it travels with the file.

The app repository is private, so this runs where both checkouts exist. It is not part of
the ordinary test run, which must not need a second repository's credentials.

There is no version header and no `426`: an earlier draft had the Worker refuse a proxy
version it did not know, and it was removed. The deployed proxy does not send such a
header, so the refusal could never fire, and a check that cannot fire is not a check.
