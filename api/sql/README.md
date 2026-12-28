# api/sql — the schema, in the order it was applied

One file per change, named `NNN_something.sql`. They are applied with
`node scripts/migrate.mjs` (see below), which records each file in
`schema_migrations` as it runs it.

## The gap at 007

007 was skipped when this sequence was written: the change it was reserved for
never landed, and 008 followed 006. Nothing is missing from the schema, but the
numbering has a hole. `scripts/migrate.mjs` reports the gap every run
(`gap in the sequence: 007`) rather than hiding it, so the next person reading the
directory does not go looking for a file that was lost.

## Applying them

```
DATABASE_URL=postgres://... node --experimental-strip-types scripts/migrate.mjs --dry-run   # what would run
DATABASE_URL=postgres://... node --experimental-strip-types scripts/migrate.mjs             # run it
```

In production there is no node and no psql: the files are pasted into the Neon SQL
Editor, one at a time, from `api/docs/operations/apply-NNN-neon.sql`. Each of those
files is the migration plus its ledger row in one transaction, with a guard that
raises instead of overwriting a checksum already recorded for that version. Pasting
a raw file from this directory instead runs its statements and records nothing, so
the ledger stops being the record of what ran - which is why
`.github/workflows/schema-drift.yml` checks both: the ledger against this directory,
and the objects themselves against the database, once a day and on every change
here.

056 is the one that matters when the site's own role (`bills_py`) changes hands: it
grants that role the live fee row it reads, the market table the admin full update
writes, and the settings the alert fan-out reads. Without it a switch of
`POSTGRES_URI` looks like it worked - the site loads and the fee settings quietly
fall back to the hardcoded constants.

Three rules, tested in `test/migrations-runner.test.ts`:

1. A file that has already been recorded is never run twice.
2. A file that was recorded and has since changed is refused, and the whole run
   stops before applying anything. Add a new migration instead of editing an old
   one.
3. Each file runs inside one transaction with its ledger row, so a file either
   lands completely or not at all.

The `bills_api` role and the database name are created in the Neon console, not
here; the files that need them guard their grants with `if exists`.

## Where the site tables' grants live

The Python site's two tables, `site_sessions` and `site_login_attempts`, are created
by the owner script `scripts/sql/python_side_tables.sql`, and that same script grants
them to `bills_py`. Their grants are deliberately not in any file here.

A grant in this directory can only be written `if exists`, and on a cold rollout the
owner script has not run yet when the migrations do: the guard sees no table, skips
the grant, and the migration still records itself as applied. The site then cannot
write a session - nobody can log in - and nothing in the migration output says why.
Creating the tables and granting on them has to be one step, so it is the owner
script's step. `test/python-role.test.ts` asserts the other side of it: after these
migrations, `bills_py` has no access to either table.

There is no row-level security on those two tables. The site is single-account today,
so every row belongs to the one account that exists and a policy would be ceremony -
and a half-written policy is worse than none, because it looks like protection. The
moment a second account signs in to the site that becomes a hole, and the fix is a
policy plus an `app.account_id` on every site query, exactly like the ledger.
