-- Repair: the market notifications written late carry the day they were written.
--
-- What it does, exactly: for every notification in the 'market' category whose
-- dedupe_key is the key of an alert already recorded in sent_alerts, and whose
-- created_at is later than the day that alert was sent, it sets created_at to
-- sent_alerts.sent_at. Nothing else is touched - no title, no subtitle, no key, no
-- read state - and no row is deleted or inserted.
--
-- Why the keys match: the owner's account keeps the plain alert hash as its dedupe
-- key (alert_fanout.dedupe_key returns the base hash for the owner), and sent_alerts
-- is keyed by that same hash. So this is exact for his own rows. A customer account
-- takes a hash derived from the key and its id, which cannot be matched back from
-- SQL; those rows are left as they are, and there are none today.
--
-- Run it once. It is safe to re-run: the second time there is nothing left with
-- created_at later than the send, and the update matches no rows.
--
-- It is not a migration and writes no ledger row: it changes data, not the schema.

begin;

update notifications n
   set created_at = s.sent_at
  from sent_alerts s
 where n.category = 'market'
   and n.dedupe_key = s.alert_hash
   and n.created_at::date > s.sent_at::date;

commit;
