#!/usr/bin/env node
/**
 * Row 21: is the proxy copy in the app the same file as the one here?
 *
 *   node scripts/proxy-parity.mjs --other /path/to/Bills-Calc-App/web-proxy/functions/v1/[[path]].js
 *
 * Read-only. Compares the bytes (line endings normalised, because the file is
 * checked out with CRLF on Windows) and the version each copy declares, and says
 * whether the other copy sends `x-bills-proxy-version`.
 *
 * This is the check that actually proves parity between the two repositories. The
 * digest beside the proxy here cannot: it travels with the file, so a change to
 * both is invisible to it. The version header cannot either: it is a compatibility
 * signal the Worker can refuse, not evidence about which file is deployed - and it
 * only exists once the app's copy sends it.
 *
 * Exit 0 = identical bytes and same version; 1 = drift (printed); 2 = the other
 * copy was not given, so nothing was compared.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const mine = join(here, '..', '..', 'web-proxy', 'functions', 'v1', '[[path]].js');

const argIndex = process.argv.indexOf('--other');
const other = argIndex === -1 ? process.env.BILLS_CALC_APP_PROXY ?? '' : process.argv[argIndex + 1] ?? '';
if (!other) {
  console.error('no other copy: pass --other <path> or set BILLS_CALC_APP_PROXY. Nothing was compared.');
  process.exit(2);
}

const normalise = (text) => text.replace(/\r\n/g, '\n');
const versionOf = (text) => (text.match(/PROXY_VERSION\s*=\s*["']([^"']+)["']/) ?? [])[1] ?? '(none)';
const digestOf = (text) => createHash('sha256').update(normalise(text), 'utf8').digest('hex');

let mineText;
let otherText;
try {
  mineText = readFileSync(mine, 'utf8');
  otherText = readFileSync(other, 'utf8');
} catch (error) {
  console.error(`could not read both copies: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}

const problems = [];
if (digestOf(mineText) !== digestOf(otherText)) {
  problems.push(`bytes differ: here ${digestOf(mineText)}, there ${digestOf(otherText)}`);
}
if (versionOf(mineText) !== versionOf(otherText)) {
  problems.push(`PROXY_VERSION differs: here ${versionOf(mineText)}, there ${versionOf(otherText)}`);
}
const mineSendsHeader = mineText.includes('x-bills-proxy-version');
const otherSendsHeader = otherText.includes('x-bills-proxy-version');
const notes = [];
if (mineSendsHeader !== otherSendsHeader) {
  // Not a failure: parity is the two files being the same file, and a header one
  // sends and the other does not is a difference in bytes that the digest above
  // already reported. It is printed because it is the difference a reader cares
  // about when the copies are close.
  notes.push('one copy sends x-bills-proxy-version and the other does not');
}

if (problems.length === 0) {
  console.log(`PASS the two proxy copies are the same file (version ${versionOf(mineText)})`);
  for (const note of notes) console.log(`  note: ${note}`);
  process.exit(0);
}
console.log(`FAIL ${problems.length} difference(s) between the two proxy copies:`);
for (const line of problems) console.log(`  ${line}`);
process.exit(1);
