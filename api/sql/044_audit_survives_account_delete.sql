-- 044: deleting an account must not delete the audit trail that names it.
--
-- 012 declared both of admin_audit's account references `on delete cascade`, so
-- deleting one account erased every audit row that actor wrote and every row about
-- them - the record of what was done to that account, gone with it, at exactly the
-- moment somebody would want to read it. Row 17.
--
-- The fix keeps the rows and drops the name: `on delete set null`, and actor_id
-- becomes nullable so a deleted actor can leave a row behind. Nothing else about
-- the table changes, and the insert policy is untouched.

alter table admin_audit drop constraint if exists admin_audit_actor_id_fkey;
alter table admin_audit drop constraint if exists admin_audit_target_id_fkey;
alter table admin_audit alter column actor_id drop not null;
alter table admin_audit
  add constraint admin_audit_actor_id_fkey
  foreign key (actor_id) references accounts(id) on delete set null;
alter table admin_audit
  add constraint admin_audit_target_id_fkey
  foreign key (target_id) references accounts(id) on delete set null;
