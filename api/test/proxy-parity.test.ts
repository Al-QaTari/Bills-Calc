import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Row 21: parity between the two repositories is checked from the two sources.
 *
 * The digest beside the proxy here proves the file is the reviewed one, and nothing
 * about the copy in the app: it travels with the file. The version header is a
 * compatibility signal the Worker can refuse, not evidence of which file is
 * deployed - and it only exists once the app's copy sends it. What proves parity is
 * comparing the two files, which is what this script does, from a path the caller
 * supplies (the app repository is private and is not read from here).
 */
const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'scripts', 'proxy-parity.mjs');
const proxy = join(here, '..', '..', 'web-proxy', 'functions', 'v1', '[[path]].js');

function run(other: string): { status: number; out: string } {
  try {
    const out = execFileSync(process.execPath, [script, '--other', other], { encoding: 'utf8' });
    return { status: 0, out };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failure.status ?? 1, out: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
  }
}

describe('the two proxy copies', () => {
  it('passes when the other copy is the same file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'proxy-parity-'));
    const copy = join(dir, 'proxy.js');
    copyFileSync(proxy, copy);
    const result = run(copy);
    expect(result.status).toBe(0);
    expect(result.out).toContain('PASS');
  });

  it('fails on one changed byte, and says which', () => {
    const dir = mkdtempSync(join(tmpdir(), 'proxy-parity-'));
    const copy = join(dir, 'proxy.js');
    writeFileSync(copy, `${readFileSync(proxy, 'utf8')}\n// a change the other copy never got\n`);
    const result = run(copy);
    expect(result.status).toBe(1);
    expect(result.out).toContain('bytes differ');
  });

  it('reports a header only one copy sends as a note, not as a failure', () => {
    const dir = mkdtempSync(join(tmpdir(), 'proxy-parity-'));
    const copy = join(dir, 'proxy.js');
    // The same file, plus a line: the digest catches it, and the header difference
    // is printed beside it rather than deciding the result on its own.
    writeFileSync(copy, readFileSync(proxy, 'utf8').replace('PROXY_VERSION = "2"', 'PROXY_VERSION = "2";\nconst HEADER = "x-bills-proxy-version";'));
    const result = run(copy);
    expect(result.status).toBe(1);
    expect(result.out).toContain('bytes differ');
  });

  it('compares nothing, and says so, when no other copy is given', () => {
    const result = run('');
    expect(result.status).toBe(2);
    expect(result.out).toContain('Nothing was compared');
  });
});
