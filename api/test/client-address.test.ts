import { describe, expect, it } from 'vitest';

import { clientAddress, sameSecret } from '../src/client-address';

/**
 * The proxy hop, as measured in production on 2026-12-18.
 *
 * Through bil5azna.pages.dev every visitor was counted under one subject, because
 * Cloudflare replaces cf-connecting-ip on a Pages subrequest. These pin the
 * replacement: the header the edge does not own, trusted only with the secret.
 */

function request(headers: Record<string, string>): Request {
  return new Request('https://bills-calc-api.example.workers.dev/v1/feed', { headers });
}

describe('the caller address behind the Pages proxy', () => {
  it('takes the proxy header when the token matches', () => {
    const address = clientAddress(
      request({
        'cf-connecting-ip': '172.70.1.1', // what Cloudflare puts on the subrequest
        'x-bills-client-ip': '203.0.113.7',
        'x-bills-proxy-token': 's3cret',
      }),
      { PROXY_TOKEN: 's3cret' },
    );
    expect(address).toBe('203.0.113.7');
  });

  it('ignores the proxy header when no token is configured', () => {
    const address = clientAddress(
      request({ 'cf-connecting-ip': '203.0.113.7', 'x-bills-client-ip': '10.0.0.9' }),
      {},
    );
    expect(address).toBe('203.0.113.7');
  });

  it('ignores the proxy header when the token is wrong or missing', () => {
    const wrong = clientAddress(
      request({
        'cf-connecting-ip': '203.0.113.7',
        'x-bills-client-ip': '10.0.0.9',
        'x-bills-proxy-token': 'not-the-token',
      }),
      { PROXY_TOKEN: 's3cret' },
    );
    expect(wrong).toBe('203.0.113.7');
    const missing = clientAddress(
      request({ 'cf-connecting-ip': '203.0.113.7', 'x-bills-client-ip': '10.0.0.9' }),
      { PROXY_TOKEN: 's3cret' },
    );
    expect(missing).toBe('203.0.113.7');
  });

  it('falls back to x-forwarded-for, then to unknown', () => {
    expect(clientAddress(request({ 'x-forwarded-for': '198.51.100.4, 10.0.0.1' }), {})).toBe(
      '198.51.100.4',
    );
    expect(clientAddress(request({}), {})).toBe('unknown');
  });

  it('compares the token without short-circuiting on the first wrong byte', () => {
    expect(sameSecret('s3cret', 's3cret')).toBe(true);
    expect(sameSecret('s3cret', 's3cres')).toBe(false);
    expect(sameSecret('s3cret', 's3cret-longer')).toBe(false);
    expect(sameSecret('', '')).toBe(true);
  });
});
