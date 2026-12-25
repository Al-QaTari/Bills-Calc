import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { migrated, PGlite, pgliteSql } from './harness';
import { catalogue, catalogueDiff } from '../src/schema-catalogue';

/**
 * Row 50: the schema the migrations produce is checked in, and any drift fails.
 *
 * Nothing compared the database that exists with the database the migrations
 * describe, and the suite granted the Worker's role everything, so a missing grant
 * or a policy that a later migration quietly dropped was invisible. This compares a
 * freshly migrated database with `api/schema.catalogue.json`, object by object:
 * tables and their columns, row-level security, policies, the grants held by
 * bills_api and bills_py, and the security-definer functions.
 *
 * Rewrite the file with UPDATE_SCHEMA=1 npx vitest run test/schema-catalogue.test.ts
 * and read the diff before committing it: a change here is a change to the database
 * every deployment must have.
 */
const live = PGlite ? describe : describe.skip;
const FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'schema.catalogue.json');

live('the schema catalogue', () => {
  it('matches the checked-in catalogue', async () => {
    const db = await migrated();
    const actual = await catalogue(pgliteSql(db));
    if (process.env.UPDATE_SCHEMA === '1') {
      writeFileSync(FILE, `${JSON.stringify(actual, null, 2)}\n`);
      await db.close();
      return;
    }
    const expected = JSON.parse(readFileSync(FILE, 'utf8')) as typeof actual;
    expect(catalogueDiff(expected, actual)).toEqual([]);
    await db.close();
  });
});

/**
 * Item 5: a PUBLIC grant read as no grant.
 *
 * The catalogue joined grantees to pg_roles, and PUBLIC is grantee oid 0 with no
 * row there, so `grant select on x to public` disappeared from the catalogue
 * entirely - the exact shape of the hole that shipped once already. It is
 * reported now, and a revoke takes it away again.
 */
live('a PUBLIC grant is in the catalogue, and its revoke takes it out', () => {
  it('shows the grant while it stands and not after it is revoked', async () => {
    const db = await migrated();
    const sql = pgliteSql(db);

    await db.exec('grant select on accounts to public');
    const open = await catalogue(sql);
    const publicRows = open.grants.filter((grant) => grant.role === 'PUBLIC');
    expect(publicRows.map((grant) => `${grant.privilege} on ${grant.table}`)).toContain(
      'SELECT on accounts',
    );

    await db.exec('revoke select on accounts from public');
    const closed = await catalogue(sql);
    expect(closed.grants.filter((grant) => grant.role === 'PUBLIC')).toEqual([]);
    await db.close();
  });
});

/**
 * Item B: a role flipped to BYPASSRLS or SUPERUSER left the catalogue, and its
 * diff, unchanged. The names were all that was recorded.
 */
live('a role attribute that widens what a role can do is reported', () => {
  it('differs on bypassRls, and the change is named', async () => {
    const db = await migrated();
    const sql = pgliteSql(db);
    const before = await catalogue(sql);
    // pglite runs as a superuser, so the attribute is granted here rather than
    // assumed: the test is about the catalogue noticing it.
    await db.exec('alter role bills_api bypassrls');
    const after = await catalogue(sql);

    const api = after.roles.find((role) => role.name === 'bills_api');
    expect(api?.bypassRls).toBe(true);
    expect(catalogueDiff(before, after)).toContain('role bills_api: bypassRls false -> true');
    await db.close();
  });
});
