# Rolling back a deploy

A deploy that goes wrong has two halves, and only one of them rolls back.

## The Worker rolls back

```
cd api
npx wrangler rollback --message "why"
```

This puts the previous version back in front of the same route. It takes seconds and
it needs no database. The deploy workflow runs the same command by itself when the
post-deploy smoke fails, so the usual case needs nobody.

To see what is deployed and what it would roll back to:

```
npx wrangler deployments list
```

## The database does not

Migrations are forward-only. A file that has run is recorded in `schema_migrations`
with the SHA-256 of the bytes that ran, and the runner refuses to run it again or to
run a version of it that has since changed. There is no `down` file, by design: an
`ALTER TABLE ... DROP COLUMN` written in a hurry is how data disappears.

What that means in practice:

- **A migration that only adds** (a column, a table, a function) can be left in place
  while the Worker is rolled back. The old Worker ignores what it does not read. This
  is the common case, and it is why the migrations are written that way.
- **A migration that rewrites stored rows** (028 rewriting `sale_net`, 029 filling
  `account_id`) cannot be undone by rolling back the Worker. The rows have changed.
  That is why those files carry preflight queries: run them before applying, and keep
  the list of rows they return.
- **If a migration must be undone**, it is a new file that does the opposite, applied
  the same way, with the same preflight. Never by editing a file that has already run:
  the runner will refuse it, and it should.

## The order when something is wrong

1. Turn the brake on: set `READ_ONLY_MODE=1` on the Worker and deploy. Reads keep
   working, writes stop, and nothing new lands while the cause is found.
2. Roll the Worker back with `wrangler rollback` if the deploy is the cause.
3. Leave the schema alone unless a migration is the cause. If it is, the new file that
   reverses it is a decision, not a step.
4. Turn the brake off by removing the variable and deploying again.

## What is not covered here

- Backups are `db_backup.yml`, run from the Actions tab, and `scripts/restore_drill.sh`
  is the rehearsal for restoring one. Neither is automatic on a rollback.
- The Streamlit side has its own deployment and is not part of this workflow.
