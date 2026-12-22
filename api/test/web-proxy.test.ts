import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

/**
 * Rows 20 and 21.
 *
 * 20: a proxy failure answered with the plain text "Bad gateway", which the app
 * parses as an error envelope and cannot read - and an upstream fetch that threw
 * escaped as a Pages 500 page. Both are JSON now, in the Worker's own shape.
 * 21: the app ships a byte-for-byte copy of this file and nothing compared them.
 * The marker used to be a hand-bumped number, so a change to the file that forgot
 * to bump it passed on both sides and the two copies could drift silently. What is
 * compared now is a SHA-256 of the bytes: any change at all fails until the
 * recorded digest is updated on purpose, and the app's copy can compare itself to
 * the same digest.
 */
const FILE = join(process.cwd(), '..', 'web-proxy', 'functions', 'v1', '[[path]].js');
const source = readFileSync(FILE, 'utf8');

type Proxy = { onRequest: (context: unknown) => Promise<Response>; PROXY_VERSION: string };

async function load(): Promise<Proxy> {
  return (await import(/* @vite-ignore */ pathToFileURL(FILE).href)) as Proxy;
}

const request = () =>
  new Request('https://pages.example/v1/snapshot', {
    method: 'GET',
    headers: { 'cf-connecting-ip': '198.51.100.9' },
  });

describe('row 20: the proxy answers in the envelope the app parses', () => {
  it('returns JSON, not text, when API_ORIGIN is missing', async () => {
    const { onRequest } = await load();
    const res = await onRequest({ request: request(), env: {} });
    expect(res.status).toBe(502);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('proxy_not_configured');
    expect(typeof body.error.message).toBe('string');
  });

  it('returns JSON when the upstream cannot be reached', async () => {
    const { onRequest } = await load();
    const spy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'));
    const res = await onRequest({ request: request(), env: { API_ORIGIN: 'https://api.example' } });
    spy.mockRestore();
    expect(res.status).toBe(502);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('proxy_upstream_unreachable');
    expect(JSON.stringify(body)).not.toContain('ECONNREFUSED');
  });

  it('passes a good answer through untouched', async () => {
    const { onRequest } = await load();
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    const res = await onRequest({ request: request(), env: { API_ORIGIN: 'https://api.example' } });
    spy.mockRestore();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"ok":true}');
  });
});

describe('row 21: the two copies are the same file', () => {
  it('matches the digest recorded beside it, so any change is a deliberate one', () => {
    const recorded = readFileSync(join(process.cwd(), '..', 'web-proxy', 'functions', 'v1', 'PROXY.sha256'), 'utf8').trim();
    // Line endings are normalised: the file is checked out with CRLF on Windows,
    // and that is not a change to the proxy.
    const normalised = source.replace(/\r\n/g, '\n');
    const digest = createHash('sha256').update(normalised, 'utf8').digest('hex');
    expect(digest).toBe(recorded);
    expect(recorded).toMatch(/^[0-9a-f]{64}$/);
  });

  it('still carries the human marker, which nothing gates on any more', async () => {
    const { PROXY_VERSION } = await load();
    expect(typeof PROXY_VERSION).toBe('string');
  });

  it('still forwards the visitor address the Worker keys its limits on', () => {
    expect(source).toContain('x-bills-client-ip');
    expect(source).toContain('x-bills-proxy-token');
  });
});
