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
`.github/workflows/checks.yml` (وظيفة `check`) checks both: the ledger against this directory,
and the objects themselves against the database, once a day and on every change
here.

056 is the one that matters when the site's own role (`bills_py`) changes hands: it
grants that role the live fee row it reads, the market table the admin full update
writes, and the settings the alert fan-out reads. Without it a switch of
`POSTGRES_URI` looks like it worked - the site loads and the fee settings quietly
fall back to the hardcoded constants.

067, 068 and 069 are the newest three, and each exists because the change before it
was already in the database when the fault was found:

- 069 corrects the fees already stored on bills. 063's ten-times rate was written
  into every bill saved while it was in force, so the rows carry a purchase fee (and,
  on a sold bill, a sale commission) ten times the sheet's. It corrects a row only
  when the stored number is exactly what the bad formula produced, only for bills
  issued on or after 2026-12-29, and never a row marked fees_confirmed - a fee he
  typed from his statement does not match the formula and is left alone.

- 068 puts the 2026-12-29 fee row back to 2.5 per 100,000. 063 read NBE's line
  («٢٫٥ في المية ألف») as 2.5 per 10,000 and wrote 0.00025, ten times too high; 064
  only made sure that row was there. 013 had it right at .000025. 063 and 064 keep
  their bytes - they are pasted - so 068 carries the correction, updating the two
  rates 063 moved and nothing else.

- 064 corrects the 2026-12-29 fee row even when it is already there. 063 inserted it
  with `on conflict (effective_on) do nothing`, so a row the fees screen had written
  first kept 2.5 per 100,000 and 063 reported success. 063's bytes are untouched -
  it is pasted, and rule 2 below is what protects it - so 064 re-runs the same
  insert with an explicit update of the two rates.
- 065 adds the six-argument `write_notification`, the one that takes the event's own
  date, because the row was being stamped with the day the run happened instead of
  the auction it reported. The five-argument writer stays, so 052's callers and
  055's grants are unchanged, and a null date still means `now()`.
- 066 adds `accounts.state_before_suspend`, the column 062 added for a block.
  Suspend writes it, resume restores it, and the date rule is only the fallback for
  rows suspended before the column existed.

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
by the owner script `scripts/sql/python_side_tables.sql`, and on a cold rollout that
same script grants them to `bills_py`. That is still the path: creating the tables and
granting on them has to be one step, and the owner script is that step.

A grant here is the repair path, not the install path. 057 grants the same four
privileges on the same two tables, guarded on the role and on both tables existing, so
it does nothing on a cold install and the owner script still does the granting. It
exists because a database can reach the state where `bills_py` is the role the site
connects as, both tables are there, and the grant is not: the owner step was skipped,
or it ran before the role existed - the script's `ELSE` branch only raises a NOTICE
and nothing re-runs it. The site then reads `site_login_attempts` for its lockout
counter and gets "permission denied", which reaches the page as a portfolio that
cannot load. `apply-057-neon.sql` is what fixes that database.

A grant in this directory written `if exists` on the tables alone is still the wrong
shape, and that is what 057 is not: on a cold rollout the migrations run before the
owner script, the guard would see no table, skip the grant, and the migration would
still record itself as applied - nobody can log in to the site and nothing in the
migration output says why. `test/apply-057-site-tables.test.ts` holds both halves:
the grant works when the tables are there, and the counter's own statement fails
without it.

There is no row-level security on those two tables. The site is single-account today,
so every row belongs to the one account that exists and a policy would be ceremony -
and a half-written policy is worse than none, because it looks like protection. The
moment a second account signs in to the site that becomes a hole, and the fix is a
policy plus an `app.account_id` on every site query, exactly like the ledger.
