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
 * dropped. The only things this file touches are the Host header, which cannot be
 * forwarded, and the client IP headers, which must describe the real connection
 * rather than whatever the client sent. It also sets `x-bills-client-ip` and,
 * when API_PROXY_TOKEN is set on the Pages project, `x-bills-proxy-token`: on a
 * Pages subrequest Cloudflare replaces `cf-connecting-ip` with the proxy's own
 * address, so the Worker needs a header of its own to key the per-address limits
 * on (api/src/client-address.ts).
 *
 * The upstream comes from the API_ORIGIN environment variable on the Pages
 * project. No default: a proxy pointing at a guessed host is worse than a proxy
 * that refuses to run.
 */

const BODYLESS = new Set(["GET", "HEAD"]);

/**
 * Bumped whenever this file changes, and asserted by both repositories: the app
 * carries a copy of this proxy, and nothing compared the two until now (row 21).
 * A change that lands in one copy and not the other fails that copy's test.
 */
export const PROXY_VERSION = "2";

/**
 * The Worker's error envelope, not a plain string (row 20).
 *
 * The app parses every failure as { error: { code, message } }; a 502 that was
 * the text "Bad gateway" reached it as an unreadable body, so a proxy that was
 * simply misconfigured looked like a crash. The code is stable, the message is
 * the app's to show, and the log keeps the detail.
 */
function proxyError(status, code, message) {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function onRequest(context) {
  const { request, env } = context;
  const upstream = String((env && env.API_ORIGIN) || "").trim().replace(/\/+$/, "");
  if (!upstream) {
    // Fail closed and say why in the log, not in the response body.
    console.error("api proxy: API_ORIGIN is not set on this Pages project");
    return proxyError(
      502,
      "proxy_not_configured",
      "خدمة الحساب غير متاحة الآن: إعداد البروكسي ناقص. جرّب بعد قليل.",
    );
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
  // Both of these are the proxy's to set, so the page's own copies go first.
  headers.delete("x-bills-client-ip");
  headers.delete("x-bills-proxy-token");
  headers.delete("x-forwarded-for");
  if (clientIp) {
    headers.set("cf-connecting-ip", clientIp);
    headers.set("x-forwarded-for", clientIp);
    // Cloudflare overwrites cf-connecting-ip on the subrequest with the proxy's
    // own address, so the Worker cannot read the visitor's address from it.
    // Measured 2026-12-18: six failed sign-ins from one visitor locked a second
    // visitor out, because both were counted under one subject. This header
    // carries the edge-recorded address, and the token is what makes the Worker
    // believe it (api/src/client-address.ts).
    headers.set("x-bills-client-ip", clientIp);
  }
  const proxyToken = String((env && env.API_PROXY_TOKEN) || "").trim();
  if (proxyToken) headers.set("x-bills-proxy-token", proxyToken);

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

  let upstreamResponse;
  try {
    upstreamResponse = await fetch(target, init);
  } catch (error) {
    // A refused connection or a DNS failure used to escape as an exception, which
    // Pages turns into a 500 with its own HTML page (row 20).
    console.error("api proxy: upstream fetch failed:", error && error.name);
    return proxyError(
      502,
      "proxy_upstream_unreachable",
      "تعذّر الوصول لخدمة الحساب الآن. جرّب بعد قليل.",
    );
  }

  // Headers are copied as they are, so a Set-Cookie with its attributes arrives
  // exactly as the Worker wrote it. A new Response is built from the upstream
  // body and status so nothing about the payload is re-encoded.
  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: upstreamResponse.headers,
  });
}
