#!/usr/bin/env node
/**
 * Apply the SQL files in api/sql, once each, and record what ran.
 *
 *   DATABASE_URL=postgres://... node --experimental-strip-types scripts/migrate.mjs --dry-run
 *   DATABASE_URL=postgres://... MIGRATIONS_ALLOWED=1 node --experimental-strip-types scripts/migrate.mjs
 *
 * The flag is there because the rules live in src/migrations.ts, the same module the
 * tests drive; Node 22 can import a TypeScript file directly with it, and the file
 * uses nothing but erasable syntax.
 *
 * The connection string comes from the environment and is never written down. The
 * rules - never re-run, refuse a changed file, report a gap - live in
 * src/migrations.ts, where they are tested; this file only reads the directory and
 * opens the connection.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { applyMigrations, planMigrations } from '../src/migrations.ts';

const here = dirname(fileURLToPath(import.meta.url));
const sqlDir = join(here, '..', 'sql');

const files = readdirSync(sqlDir)
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => ({ version: name, sql: readFileSync(join(sqlDir, name), 'utf8') }));

const connectionString = process.env.DATABASE_URL ?? '';
if (!connectionString) {
  console.error('DATABASE_URL is not set. Nothing was applied.');
  process.exit(2);
}

const dryRun = process.argv.includes('--dry-run');

// No DDL while the site is open: applying migrations is a deliberate act, so it
// needs its own permission in the environment rather than happening because someone
// ran the script. --dry-run is always allowed; it changes nothing.
if (!dryRun && (process.env.MIGRATIONS_ALLOWED ?? '').trim() !== '1') {
  console.error(
    'MIGRATIONS_ALLOWED is not set to 1. Nothing was applied.\n' +
      'Run with --dry-run to see what would happen, then set MIGRATIONS_ALLOWED=1 to apply.',
  );
  process.exit(2);
}
const sql = postgres(connectionString, { max: 1, prepare: false, fetch_types: false });

try {
  if (dryRun) {
    const plan = await planMigrations(sql, files);
    console.log(`pending: ${plan.pending.map((file) => file.version).join(', ') || '(none)'}`);
    console.log(`already applied: ${plan.already.length}`);
    if (plan.changed.length > 0) console.log(`changed since applied: ${plan.changed.map((c) => c.version).join(', ')}`);
    if (plan.missing.length > 0) console.log(`gap in the sequence: ${plan.missing.join(', ')}`);
  } else {
    const { applied, plan } = await applyMigrations(sql, files);
    console.log(`applied: ${applied.join(', ') || '(none)'}`);
    console.log(`already applied: ${plan.already.length}`);
    if (plan.missing.length > 0) console.log(`gap in the sequence: ${plan.missing.join(', ')}`);
  }
} catch (error) {
  console.error(String(error instanceof Error ? error.message : error));
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
