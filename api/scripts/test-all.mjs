#!/usr/bin/env node
/**
 * The whole api suite, in one command, with a report he can read.
 *
 * `npm test` already runs every file - this adds the two things that were missing
 * when the full cycle "could not finish in one command":
 *
 *   1. It runs the files in batches, so one long run is a sequence of short ones.
 *      A terminal has no window to run out of, but CI jobs, editor tasks and
 *      agents do; `--window` lets a caller stop before its own limit and pick the
 *      same run up again with `--resume`, instead of losing it.
 *   2. It prints one summary at the end: how many files ran, and every test that
 *      passed, failed or was skipped, by name - the report he asks for, instead of
 *      scrolling a wall of dots.
 *
 * Exit code is 0 only when every test that ran passed and every file ran.
 *
 *   npm run test:all                 the whole suite
 *   npm run test:all -- --batch 20   fewer vitest starts, longer each
 *   npm run test:all -- --window 100 stop before a 100-second command limit
 *   npm run test:all -- --resume     continue the run the state file holds
 *   npm run test:all -- --json out.json
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DIR = join(API_DIR, 'test');
const STATE = join(API_DIR, 'node_modules', '.cache', 'test-all-state.json');
const OUT = join(API_DIR, 'node_modules', '.cache', 'test-all-vitest.json');

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value === undefined || value.startsWith('--') ? true : value;
}

const batch = Number(arg('batch', 15));
const window = Number(arg('window', 0));
const resume = Boolean(arg('resume', false));
const jsonOut = arg('json', null);

const files = readdirSync(TEST_DIR)
  .filter((name) => name.endsWith('.test.ts'))
  .sort()
  .map((name) => join('test', name));

let state = { done: {}, startedAt: new Date().toISOString() };
if (resume && existsSync(STATE)) state = JSON.parse(readFileSync(STATE, 'utf8'));
if (!resume) state = { done: {}, startedAt: new Date().toISOString() };

const startedAt = Date.now();
const remaining = files.filter((file) => !state.done[file]);
let ranThisWindow = 0;

for (let index = 0; index < remaining.length; index += batch) {
  if (window > 0 && ranThisWindow > 0 && (Date.now() - startedAt) / 1000 > window) break;
  const slice = remaining.slice(index, index + batch);
  rmSync(OUT, { force: true });
  const result = spawnSync(
    'npx',
    ['vitest', 'run', ...slice, '--reporter=json', `--outputFile=${OUT}`],
    { cwd: API_DIR, encoding: 'utf8' },
  );
  if (!existsSync(OUT)) {
    // vitest itself failed (a transform error, a missing module): say so and stop,
    // rather than report the batch as passed.
    console.error(result.stdout ?? '');
    console.error(result.stderr ?? '');
    console.error(`vitest produced no report for ${slice.length} file(s); stopping.`);
    process.exit(1);
  }
  const report = JSON.parse(readFileSync(OUT, 'utf8'));
  for (const file of report.testResults ?? []) {
    const relative = file.name.replace(`${API_DIR}/`, '');
    state.done[relative] = {
      status: file.status,
      tests: (file.assertionResults ?? []).map((test) => ({
        name: test.fullName,
        status: test.status,
      })),
    };
  }
  // A file that vitest could not even load has no testResults entry; record it so
  // the count at the end is honest.
  for (const file of slice) {
    if (!state.done[file]) state.done[file] = { status: 'failed', tests: [], loadError: true };
  }
  writeFileSync(STATE, JSON.stringify(state, null, 2));
  ranThisWindow += slice.length;
  const passed = Object.values(state.done).filter((entry) => entry.status === 'passed').length;
  process.stdout.write(`\r${passed}/${files.length} files passed`);
}

const entries = Object.entries(state.done);
const tests = entries.flatMap(([file, entry]) => entry.tests.map((test) => ({ ...test, file })));
const failed = tests.filter((test) => test.status === 'failed');
const skipped = tests.filter((test) => test.status === 'pending' || test.status === 'skipped');
const passed = tests.filter((test) => test.status === 'passed');
const notRun = files.filter((file) => !state.done[file]);

console.log('');
console.log(
  `files: ${entries.length} run of ${files.length}, ${entries.filter(([, e]) => e.status === 'passed').length} passed, ` +
    `${entries.filter(([, e]) => e.status !== 'passed').length} not passing, ${notRun.length} not run yet`,
);
console.log(`tests: ${passed.length} passed, ${failed.length} failed, ${skipped.length} skipped`);

for (const [file, entry] of entries) {
  if (entry.status !== 'passed') console.log(`  NOT PASSING  ${file}${entry.loadError ? ' (file did not load)' : ''}`);
}
for (const test of failed) console.log(`  FAILED  ${test.file} :: ${test.name}`);
for (const test of skipped) console.log(`  SKIPPED ${test.file} :: ${test.name}`);

if (notRun.length > 0) {
  console.log(`\n${notRun.length} file(s) still to run; continue with: npm run test:all -- --resume`);
}

if (jsonOut) writeFileSync(String(jsonOut), JSON.stringify({ files: entries.length, tests: tests.length, passed: passed.length, failed: failed.length, skipped: skipped.length, notRun }, null, 2));

const ok = failed.length === 0 && notRun.length === 0 && entries.every(([, e]) => e.status === 'passed');
if (ok) rmSync(STATE, { force: true });
process.exit(ok ? 0 : 1);
