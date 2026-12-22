#!/usr/bin/env node
/**
 * Row 50: does the database this points at match the schema the migrations describe?
 *
 *   DATABASE_URL='postgres://...' node --experimental-strip-types scripts/schema-check.mjs
 *
 * Read-only: it runs no DDL and writes nothing. It reads the catalogue and compares
 * it with api/schema.catalogue.json, which is generated from a freshly migrated
 * database by test/schema-catalogue.test.ts (UPDATE_SCHEMA=1). Prints one line per
 * difference and exits 1 if there is any, so it can be a CI step or a cron check
 * against production.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { catalogue, catalogueDiff } from '../src/schema-catalogue.ts';

const here = dirname(fileURLToPath(import.meta.url));
const expected = JSON.parse(readFileSync(join(here, '..', 'schema.catalogue.json'), 'utf8'));

const connectionString = process.env.DATABASE_URL ?? '';
if (!connectionString) {
  console.error('DATABASE_URL is not set. Nothing was read.');
  process.exit(2);
}

const sql = postgres(connectionString, { max: 1, prepare: false, fetch_types: false });
try {
  const actual = await catalogue(sql);
  const differences = catalogueDiff(expected, actual);
  if (differences.length === 0) {
    console.log(`PASS the database matches api/schema.catalogue.json (${actual.tables.length} tables, ${actual.grants.length} grants, ${actual.policies.length} policies)`);
  } else {
    console.log(`FAIL ${differences.length} difference(s) from api/schema.catalogue.json:`);
    for (const line of differences) console.log(`  ${line}`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(String(error instanceof Error ? error.message : error));
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
