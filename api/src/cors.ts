/**
 * CORS for the Flutter web build on GitHub Pages and for local development.
 * The Android APK does not send an Origin header, so it needs none of this.
 */
export function allowedOrigins(env: { ALLOWED_ORIGINS?: string }): string[] {
  const raw = env.ALLOWED_ORIGINS ?? '';
  const list = raw
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  // No default (row 55): the old GitHub Pages origin was baked in as a fallback,
  // so a deployment that forgot ALLOWED_ORIGINS still trusted a host that may no
  // longer be his. An empty list means no origin is allowed, which is the honest
  // reading of "nobody configured this" - and wrangler.jsonc sets the real list.
  return list;
}

export function corsHeaders(origin: string | null, allowed: string[]): Record<string, string> {
  const headers: Record<string, string> = {
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    // idempotency-key is sent by the web build on every bill write (api_client's
    // addBill/updateBill), and a preflight that does not allow it makes the
    // browser refuse the request before the Worker ever sees it - row 13.
    'Access-Control-Allow-Headers': 'authorization,content-type,if-none-match,idempotency-key',
    'Access-Control-Expose-Headers': 'etag, content-disposition',
    'Access-Control-Max-Age': '86400',
  };
  if (origin && allowed.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

export function withCors(response: Response, origin: string | null, allowed: string[]): Response {
  const merged = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders(origin, allowed))) merged.set(k, v);
  return new Response(response.body, { status: response.status, headers: merged });
}
