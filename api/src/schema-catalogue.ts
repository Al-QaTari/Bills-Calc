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
  tables: {
    name: string;
    rls: boolean;
    forced: boolean;
    columns: string[];
    /** Column defaults, as Postgres prints them: the value a row gets when omitted. */
    defaults: string[];
    constraints: string[];
    indexes: string[];
  }[];
  /**
   * `qual` and `check` are the policy's own expressions, as Postgres prints them.
   * Without them a policy could be replaced by a weaker one with the same name and
   * the catalogue would call it unchanged - which is the failure that matters here.
   */
  policies: { table: string; name: string; command: string; roles: string[]; qual: string | null; check: string | null }[];
  grants: { role: string; table: string; privilege: string }[];
  /** EXECUTE on the functions, per role: a security-definer function is a door. */
  functionGrants: { role: string; function: string; args: string }[];
  functions: { name: string; args: string; securityDefiner: boolean }[];
  /**
   * The role's name and the attributes that widen what it can do. A name alone
   * hid the worst change there is: a role flipped to BYPASSRLS reads every
   * account's rows whatever the policies say, and SUPERUSER skips them
   * outright - both left the catalogue, and its diff, untouched.
   */
  roles: {
    name: string;
    superuser: boolean;
    bypassRls: boolean;
    createRole: boolean;
    canLogin: boolean;
    inherit: boolean;
  }[];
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
const ROLES = ['bills_api', 'bills_py'];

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
  const columns = await sql.unsafe<{
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: string;
    column_default: string | null;
  }[]>(
    `select table_name, column_name, data_type, is_nullable, column_default
       from information_schema.columns
      where table_schema = 'public'
      order by table_name, ordinal_position`,
  );
  // Constraints and indexes by their own definition text: a unique index that
  // 045 added is a rule the application depends on, and a catalogue that only
  // listed columns would not notice it disappearing.
  const constraints = await sql.unsafe<{ table_name: string; definition: string }[]>(
    `select c.relname as table_name, pg_get_constraintdef(con.oid) as definition
       from pg_constraint con join pg_class c on c.oid = con.conrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname <> all($1::text[])
        -- Not-null is already in the column list (':notnull'). Whether Postgres
        -- keeps it as a constraint row differs by version (17 does, 16 does not),
        -- and a catalogue that differs between two servers of the same schema is
        -- noise, not a finding.
        and con.contype <> 'n'
      order by c.relname, definition`,
    [NOT_SCHEMA],
  );
  const indexes = await sql.unsafe<{ table_name: string; definition: string }[]>(
    `select tablename as table_name, indexdef as definition
       from pg_indexes
      where schemaname = 'public' and tablename <> all($1::text[])
      order by tablename, indexdef`,
    [NOT_SCHEMA],
  );
  const policies = await sql.unsafe<{
    tablename: string;
    policyname: string;
    cmd: string;
    roles: string[];
    qual: string | null;
    with_check: string | null;
  }[]>(
    `select tablename, policyname, cmd, roles::text[] as roles, qual, with_check
       from pg_policies where schemaname = 'public'
      order by tablename, policyname`,
  );
  // The table ACL itself, not information_schema.role_table_grants: that view is
  // filtered by what the *current* user may see, and it reported nothing for
  // bills_py even where the grant exists, which is how a role's privileges went
  // uncatalogued. aclexplode reads the same ACL Postgres enforces.
  const grants = await sql.unsafe<{ grantee: string; table_name: string; privilege_type: string }[]>(
    // PUBLIC is a grantee with oid 0 and no row in pg_roles, so an inner join
    // dropped it: a table open to everyone read as a table open to nobody, which
    // is exactly the shape of the hole this catalogue exists to catch. It is
    // named 'PUBLIC' here, the way Postgres writes it in a GRANT.
    `select coalesce(r.rolname, 'PUBLIC') as grantee, c.relname as table_name, a.privilege_type
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       cross join lateral aclexplode(c.relacl) a
       left join pg_roles r on r.oid = a.grantee
      where n.nspname = 'public' and c.relkind = 'r'
        and c.relname <> all($2::text[])
        and (r.rolname = any($1::text[]) or a.grantee = 0)
      order by coalesce(r.rolname, 'PUBLIC'), c.relname, a.privilege_type`,
    [ROLES, NOT_SCHEMA],
  );
  const functionGrants = await sql.unsafe<{ role: string; name: string; args: string }[]>(
    // Same for functions: a security-definer function granted to PUBLIC is the
    // widest door in the schema, and it used to be invisible here.
    `select coalesce(r.rolname, 'PUBLIC') as role,
            p.proname as name,
            pg_get_function_identity_arguments(p.oid) as args
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       cross join lateral aclexplode(p.proacl) a
       left join pg_roles r on r.oid = a.grantee
      where n.nspname = 'public' and a.privilege_type = 'EXECUTE'
        and (r.rolname = any($1::text[]) or a.grantee = 0)
      order by coalesce(r.rolname, 'PUBLIC'), p.proname, args`,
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
  const roles = await sql.unsafe<
    {
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreaterole: boolean;
      rolcanlogin: boolean;
      rolinherit: boolean;
    }[]
  >(
    `select rolname, rolsuper, rolbypassrls, rolcreaterole, rolcanlogin, rolinherit
       from pg_roles where rolname = any($1::text[]) order by rolname`,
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
      defaults: columns
        .filter((column) => column.table_name === table.name && column.column_default !== null)
        .map((column) => `${column.column_name}=${column.column_default}`),
      constraints: constraints
        .filter((row) => row.table_name === table.name)
        .map((row) => row.definition),
      indexes: indexes.filter((row) => row.table_name === table.name).map((row) => row.definition),
    })),
    policies: policies.map((policy) => ({
      table: policy.tablename,
      name: policy.policyname,
      command: policy.cmd,
      roles: [...(policy.roles ?? [])].sort(),
      qual: policy.qual ?? null,
      check: policy.with_check ?? null,
    })),
    grants: grants.map((grant) => ({
      role: grant.grantee,
      table: grant.table_name,
      privilege: grant.privilege_type,
    })),
    functionGrants: functionGrants.map((grant) => ({
      role: grant.role,
      function: grant.name,
      args: grant.args,
    })),
    functions: functions.map((fn) => ({ name: fn.name, args: fn.args, securityDefiner: fn.secdef })),
    roles: roles.map((role) => ({
      name: role.rolname,
      superuser: role.rolsuper,
      bypassRls: role.rolbypassrls,
      createRole: role.rolcreaterole,
      canLogin: role.rolcanlogin,
      inherit: role.rolinherit,
    })),
  };
}

/** Every difference between two catalogues, as short readable lines. */
export function catalogueDiff(expected: Catalogue, actual: Catalogue): string[] {
  const out: string[] = [];
  const key = (value: unknown): string => JSON.stringify(value);

  const setDiff = (label: string, expectedList: unknown[], actualList: unknown[], describe: (item: never) => string) => {
    const have = new Set(actualList.map(key));
    const want = new Set(expectedList.map(key));
    for (const item of expectedList) if (!have.has(key(item))) out.push(`missing ${label} ${describe(item as never)}`);
    for (const item of actualList) if (!want.has(key(item))) out.push(`unexpected ${label} ${describe(item as never)}`);
  };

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
    setDiff(`default on ${name}`, table.defaults, have.defaults, (value: string) => value);
    setDiff(`constraint on ${name}`, table.constraints, have.constraints, (value: string) => value);
    setDiff(`index on ${name}`, table.indexes, have.indexes, (value: string) => value);
  }
  for (const name of actualTables.keys()) {
    if (!expectedTables.has(name)) out.push(`unexpected table ${name}`);
  }


  setDiff('policy', expected.policies, actual.policies, (policy: { table: string; name: string }) => `${policy.name} on ${policy.table}`);
  setDiff('grant', expected.grants, actual.grants, (grant: { role: string; table: string; privilege: string }) => `${grant.privilege} on ${grant.table} to ${grant.role}`);
  setDiff('function', expected.functions, actual.functions, (fn: { name: string; args: string }) => `${fn.name}(${fn.args})`);
  setDiff(
    'function grant',
    expected.functionGrants,
    actual.functionGrants,
    (grant: { role: string; function: string; args: string }) => `EXECUTE on ${grant.function}(${grant.args}) to ${grant.role}`,
  );
  // Roles by name, then their attributes. A role that gained BYPASSRLS or
  // SUPERUSER is a different database even though every name is unchanged, so
  // the diff has to say it.
  const expectedRoles = new Map(expected.roles.map((role) => [role.name, role]));
  const actualRoles = new Map(actual.roles.map((role) => [role.name, role]));
  for (const [name, role] of expectedRoles) {
    const now = actualRoles.get(name);
    if (!now) {
      out.push(`missing role ${name}`);
      continue;
    }
    for (const attribute of ['superuser', 'bypassRls', 'createRole', 'canLogin', 'inherit'] as const) {
      if (role[attribute] !== now[attribute]) {
        out.push(`role ${name}: ${attribute} ${String(role[attribute])} -> ${String(now[attribute])}`);
      }
    }
  }
  return out;
}
