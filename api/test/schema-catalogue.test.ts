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
