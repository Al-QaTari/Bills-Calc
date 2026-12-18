/**
 * Pages Function: /v1/* on the site's own host, forwarded to the Worker.
 *
 * Why it exists: the app's session cookie is only first-party if the page and the
 * API answer on the same registrable domain. bills-calc-web.pages.dev and the
 * Worker's workers.dev host are different domains, so the cookie would be
 * third-party and Safari drops it without saying so. With this route the page
 * calls /v1 on its own origin and the cookie stays first-party.
 *
 * What it must not do: change anything. The method, the body and the response go
 * through as they are, Set-Cookie included: not rewritten, not re-set, not
 * dropped. The only two things this file touches are the Host header, which
 * cannot be forwarded, and the client IP headers, which must describe the real
 * connection rather than whatever the client sent.
 *
 * The upstream comes from the API_ORIGIN environment variable on the Pages
 * project. No default: a proxy pointing at a guessed host is worse than a proxy
 * that refuses to run.
 */

const BODYLESS = new Set(["GET", "HEAD"]);

export async function onRequest(context) {
  const { request, env } = context;
  const upstream = String((env && env.API_ORIGIN) || "").trim().replace(/\/+$/, "");
  if (!upstream) {
    // Fail closed and say why in the log, not in the response body.
    console.error("api proxy: API_ORIGIN is not set on this Pages project");
    return new Response("Bad gateway", { status: 502 });
  }

  const incoming = new URL(request.url);
  const target = upstream + incoming.pathname + incoming.search;

  const headers = new Headers(request.headers);
  headers.delete("host");

  // The Worker keys its per-IP limits on cf-connecting-ip, then on the first
  // x-forwarded-for entry (api/src/throttle.ts, ipSubject). cf-connecting-ip on
  // this request is set by Cloudflare's edge, so it is the visitor's address and
  // not something the page could choose. Whatever the client sent in
  // x-forwarded-for is discarded first, then both headers are set from that one
  // address, so the Worker cannot end up keying every customer on the proxy.
  const clientIp = request.headers.get("cf-connecting-ip");
  headers.delete("x-forwarded-for");
  if (clientIp) {
    headers.set("cf-connecting-ip", clientIp);
    headers.set("x-forwarded-for", clientIp);
  }

  const init = {
    method: request.method,
    headers,
    redirect: "manual",
  };
  if (!BODYLESS.has(request.method)) {
    // Buffered on purpose: the API takes small JSON bodies, and a buffer keeps
    // the bytes identical without depending on stream duplex support.
    init.body = await request.arrayBuffer();
  }

  const upstreamResponse = await fetch(target, init);

  // Headers are copied as they are, so a Set-Cookie with its attributes arrives
  // exactly as the Worker wrote it. A new Response is built from the upstream
  // body and status so nothing about the payload is re-encoded.
  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: upstreamResponse.headers,
  });
}
