-- Repair: the market notifications written late carry the day they were written.
--
-- What it does, exactly: for every notification in the 'market' category whose
-- dedupe_key is the key of an alert already recorded in sent_alerts, and whose
-- created_at is later than the day that alert was sent, it sets created_at to the
-- moment the alert was sent. Nothing else is touched - no title, no subtitle, no
-- key, no read state - and no row is deleted or inserted. A row whose created_at
-- is already on or before the send day is left alone, so a notification that was
-- written on time, and one that was legitimately re-raised later, both stay put.
--
-- Why the keys match: the owner's account keeps the plain alert hash as its dedupe
-- key (alert_fanout.dedupe_key returns the base hash for the owner), and sent_alerts
-- is keyed by that same hash. So this is exact for his own rows. A customer account
-- takes a hash derived from the key and its id, which cannot be matched back from
-- SQL; those rows are left as they are, and there are none today.
--
-- THE CASTS ARE THE POINT. sent_alerts.sent_at is VARCHAR(40)
-- (scripts/sql/python_side_tables.sql), not a timestamp, and it holds what Python's
-- datetime.now().isoformat() writes: '2026-12-24T09:15:32.123456'. Assigning that
-- text straight to notifications.created_at - a timestamptz - is refused by
-- Postgres ("column created_at is of type timestamp with time zone but expression is
-- of type character varying"), which is what aborted the first version of this file.
-- The text is parsed explicitly, and parsed the same way on both sides of the
-- comparison: the string carries no offset, it was written by a runner on UTC, so
-- it is read as UTC. The regex guard keeps a row with a malformed sent_at out of the
-- cast instead of failing the whole statement.
--
-- Run it once. It is safe to re-run: after it, created_at's day equals the send day
-- and the `>` below matches nothing.
--
-- It is not a migration and writes no ledger row: it changes data, not the schema.

begin;

with matched as (
  select n.id as id, s.sent_at as sent_at
    from notifications n
    join sent_alerts s on s.alert_hash = n.dedupe_key
   where n.category = 'market'
     and s.sent_at is not null
     -- 'YYYY-MM-DD' then either 'T' or a space, then HH:MM: everything
     -- datetime.now().isoformat() writes, and nothing that would fail the cast.
     and s.sent_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}'
)
update notifications n
   set created_at = (m.sent_at::timestamp) at time zone 'UTC'
  from matched m
 where n.id = m.id
   and n.created_at::date > (m.sent_at::timestamp)::date;

commit;
