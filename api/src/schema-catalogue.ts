import type { Sql } from './db';

/**
 * Row 50: the schema as a comparable object.
 *
 * The suite used to grant the Worker's role everything on every table, so a
 * migration that forgot a grant could never fail a test - and nothing compared the
 * database that exists with the database the migrations describe. This module reads
 * the catalogue into one deterministic structure: the tables and their columns, the
 * policies, which role holds which privilege, the security-definer functions, and
 * which tables have row-level security on.
 *
 * Two things use it: a test that compares a freshly migrated database with the
 * checked-in `schema.catalogue.json`, and `scripts/schema-check.mjs`, which does the
 * same against his production database and prints what is missing. Both read only.
 */
export interface Catalogue {
  tables: { name: string; rls: boolean; forced: boolean; columns: string[] }[];
  policies: { table: string; name: string; command: string; roles: string[] }[];
  grants: { role: string; table: string; privilege: string }[];
  functions: { name: string; args: string; securityDefiner: boolean }[];
  roles: string[];
}

/**
 * The Worker's role only.
 *
 * bills_py's grants are asserted where the Python side is exercised
 * (test/python-role.test.ts and tests/test_bills_py_rls.py), because the wasm
 * Postgres the suite runs on does not report a grant made to a NOLOGIN role in
 * information_schema the way a real server does - and a catalogue that disagrees
 * with itself across engines is worse than one that covers less.
 */
const ROLES = ['bills_api'];

/** The runner's own ledger is not part of the application's schema. */
const NOT_SCHEMA = ['schema_migrations'];

export async function catalogue(sql: Sql): Promise<Catalogue> {
  const tables = await sql.unsafe<{ name: string; rls: boolean; forced: boolean }[]>(
    `select c.relname as name,
            c.relrowsecurity as rls,
            c.relforcerowsecurity as forced
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and c.relname <> all($1::text[])
      order by c.relname`,
    [NOT_SCHEMA],
  );
  const columns = await sql.unsafe<{ table_name: string; column_name: string; data_type: string; is_nullable: string }[]>(
    `select table_name, column_name, data_type, is_nullable
       from information_schema.columns
      where table_schema = 'public'
      order by table_name, ordinal_position`,
  );
  const policies = await sql.unsafe<{ tablename: string; policyname: string; cmd: string; roles: string[] }[]>(
    `select tablename, policyname, cmd, roles::text[] as roles
       from pg_policies where schemaname = 'public'
      order by tablename, policyname`,
  );
  const grants = await sql.unsafe<{ grantee: string; table_name: string; privilege_type: string }[]>(
    `select grantee, table_name, privilege_type
       from information_schema.role_table_grants
      where table_schema = 'public' and grantee = any($1::text[])
      order by grantee, table_name, privilege_type`,
    [ROLES],
  );
  const functions = await sql.unsafe<{ name: string; args: string; secdef: boolean }[]>(
    `select p.proname as name,
            pg_get_function_identity_arguments(p.oid) as args,
            p.prosecdef as secdef
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
      order by p.proname, args`,
  );
  const roles = await sql.unsafe<{ rolname: string }[]>(
    `select rolname from pg_roles where rolname = any($1::text[]) order by rolname`,
    [ROLES],
  );

  return {
    tables: tables.map((table) => ({
      name: table.name,
      rls: table.rls,
      forced: table.forced,
      columns: columns
        .filter((column) => column.table_name === table.name)
        .map((column) => `${column.column_name}:${column.data_type}${column.is_nullable === 'NO' ? ':notnull' : ''}`),
    })),
    policies: policies.map((policy) => ({
      table: policy.tablename,
      name: policy.policyname,
      command: policy.cmd,
      roles: [...(policy.roles ?? [])].sort(),
    })),
    grants: grants.map((grant) => ({
      role: grant.grantee,
      table: grant.table_name,
      privilege: grant.privilege_type,
    })),
    functions: functions.map((fn) => ({ name: fn.name, args: fn.args, securityDefiner: fn.secdef })),
    roles: roles.map((role) => role.rolname),
  };
}

/** Every difference between two catalogues, as short readable lines. */
export function catalogueDiff(expected: Catalogue, actual: Catalogue): string[] {
  const out: string[] = [];
  const key = (value: unknown): string => JSON.stringify(value);

  const expectedTables = new Map(expected.tables.map((table) => [table.name, table]));
  const actualTables = new Map(actual.tables.map((table) => [table.name, table]));
  for (const [name, table] of expectedTables) {
    const have = actualTables.get(name);
    if (!have) {
      out.push(`missing table ${name}`);
      continue;
    }
    if (have.rls !== table.rls) out.push(`table ${name}: row-level security is ${have.rls}, expected ${table.rls}`);
    if (have.forced !== table.forced) out.push(`table ${name}: force row-level security is ${have.forced}, expected ${table.forced}`);
    for (const column of table.columns) {
      if (!have.columns.includes(column)) out.push(`table ${name}: missing column ${column}`);
    }
    for (const column of have.columns) {
      if (!table.columns.includes(column)) out.push(`table ${name}: unexpected column ${column}`);
    }
  }
  for (const name of actualTables.keys()) {
    if (!expectedTables.has(name)) out.push(`unexpected table ${name}`);
  }

  const setDiff = (label: string, expectedList: unknown[], actualList: unknown[], describe: (item: never) => string) => {
    const have = new Set(actualList.map(key));
    const want = new Set(expectedList.map(key));
    for (const item of expectedList) if (!have.has(key(item))) out.push(`missing ${label} ${describe(item as never)}`);
    for (const item of actualList) if (!want.has(key(item))) out.push(`unexpected ${label} ${describe(item as never)}`);
  };

  setDiff('policy', expected.policies, actual.policies, (policy: { table: string; name: string }) => `${policy.name} on ${policy.table}`);
  setDiff('grant', expected.grants, actual.grants, (grant: { role: string; table: string; privilege: string }) => `${grant.privilege} on ${grant.table} to ${grant.role}`);
  setDiff('function', expected.functions, actual.functions, (fn: { name: string; args: string }) => `${fn.name}(${fn.args})`);
  for (const role of expected.roles) if (!actual.roles.includes(role)) out.push(`missing role ${role}`);
  return out;
}
