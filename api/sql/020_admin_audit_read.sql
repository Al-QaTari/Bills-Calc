-- 020: admin_audit becomes readable, and only by the admin.
--
-- 012 created the table with an insert grant and an insert policy: the log was
-- written and could never be read back through the API. A log nobody can read is
-- not an audit trail, it is a write-only receipt.
--
-- The read policy asks app_is_admin() (004), which is a security-definer lookup
-- of the caller's own row, so a customer reading the table gets nothing even if a
-- route ever forgot its requireAdmin. Both the grant and the policy live inside
-- the role check, like 012, so a test database without the bills_api role is left
-- untouched; and if 004 has not been applied yet the policy is skipped rather than
-- failing the migration, which leaves the role with no read access at all - the
-- safe direction.
--
-- Safe to re-run. Apply before deploying GET /v1/admin/audit.

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_api')
     and exists (select 1 from pg_proc where proname = 'app_is_admin') then
    grant select on admin_audit to bills_api;
    drop policy if exists admin_audit_read on admin_audit;
    create policy admin_audit_read on admin_audit for select to bills_api
      using (app_is_admin());
  end if;
end $$;
