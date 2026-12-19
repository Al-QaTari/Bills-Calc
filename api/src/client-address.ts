/**
 * The caller's address, for the per-address limits.
 *
 * `cf-connecting-ip` is the address Cloudflare recorded for the connection, and
 * it is what these limits keyed on until now. That holds for a request that
 * arrives at the Worker directly. It does not hold for a request that arrives
 * through the Pages Function in `web-proxy/`: Cloudflare sets
 * `cf-connecting-ip` on that subrequest itself, so the value the Function wrote
 * is replaced by the proxy's own address and every visitor shares one bucket.
 * Measured 2026-12-18: six failed sign-ins from one address through
 * bil5azna.pages.dev, and a different address got 429 without trying.
 *
 * The fix is a second header the edge does not own, plus a shared secret: a
 * plain header would let anyone on the workers.dev host pick their own bucket
 * and walk past both limits.
 *
 *   - Pages sets `x-bills-client-ip` to the edge-recorded address and
 *     `x-bills-proxy-token` to API_PROXY_TOKEN.
 *   - The Worker trusts `x-bills-client-ip` only when the token matches
 *     PROXY_TOKEN, and ignores both otherwise.
 *
 * With PROXY_TOKEN unset nothing changes: the old headers decide, exactly as
 * before. So the Worker can deploy first and the Pages variable can be added
 * after, and there is never a window where a caller is limited on the wrong key.
 */

/** Constant-time compare, so a wrong token cannot be found one byte at a time. */
export function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) {
    diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return diff === 0;
}

export function clientAddress(request: Request, env: { PROXY_TOKEN?: string }): string {
  const expected = (env.PROXY_TOKEN ?? '').trim();
  if (expected !== '') {
    const sent = (request.headers.get('x-bills-proxy-token') ?? '').trim();
    const claimed = (request.headers.get('x-bills-client-ip') ?? '').trim();
    if (claimed !== '' && sameSecret(sent, expected)) return claimed;
  }
  return (
    request.headers.get('cf-connecting-ip') ??
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    'unknown'
  );
}
