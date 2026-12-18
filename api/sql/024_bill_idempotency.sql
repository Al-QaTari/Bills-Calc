-- 024: one create per client key, and a cap that cannot be raced.
--
-- Two defects, one migration.
--
-- 1. A double tap, a retry after a timeout and a form submitted twice all arrived
--    as two creates: `postBill` had nothing to tell a repeat from a new bill, so
--    the wallet ended up with two identical rows. The client now sends a key it
--    invents per create (the `Idempotency-Key` header, or `idempotencyKey` in the
--    body), and this column plus the unique index below make the second row
--    impossible: one live bill per (account, key).
--
--    The index covers live rows only. A bill the customer deleted is not the
--    answer to a replayed create, so its key must not block a new one.
--
-- 2. The 20000-bill cap was a `count(*)` and then an insert, with nothing between
--    them, so two requests could both read 19999 and both insert. The Worker now
--    takes the account's own row lock first (`select ... for update` in
--    src/handlers/ledger.ts), which serialises creates per account. No schema
--    change is needed for that half; it is here because the two ship together.
--
-- Safe to re-run. Apply before deploying the Worker that writes the key.

alter table tbill_purchases add column if not exists idempotency_key text;

create unique index if not exists tbill_purchases_idempotency_idx
  on tbill_purchases (account_id, idempotency_key)
  where idempotency_key is not null and deleted_at is null;

-- A caller that sends no key (the Python side, an older build) keeps working:
-- the column stays null and the partial index ignores the row.
