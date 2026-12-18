-- حساب أدمن واحد في قاعدة الاختبار، زي tests/support.py بيزرعه في sqlite.
-- التركيب البارد بيسيب accounts فاضي، والدفتر بيرفض يقرا من غيره.
insert into accounts (id, google_sub, email, name, state, is_admin)
values ('99999999-9999-9999-9999-999999999999', 'test-admin',
        'admin@test.invalid', 'Test Admin', 'active', true)
on conflict (id) do nothing;
