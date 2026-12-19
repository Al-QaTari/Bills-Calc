# /v1 proxy for the web app

A Cloudflare Pages Function that answers `/v1/*` on the site's own host and
forwards to the Worker, so the app's session cookie is first-party.

## Why

A cookie is first-party only when the page and the API share a registrable
domain. `bills-calc-web.pages.dev` and the Worker's `*.workers.dev` host do not,
so the cookie would be third-party and Safari drops it without an error. With
this route the page calls `/v1` on its own origin and the browser keeps the
cookie.

## What it does, and what it refuses to do

`functions/v1/[[path]].js` forwards the method, the path, the query and the body
unchanged, and returns the Worker's response unchanged: status, headers and
`Set-Cookie` exactly as sent, not rewritten, not re-set, not dropped. Redirects
are handed to the browser instead of being followed.

The only two things it touches are the headers it must:

- `Host` is dropped, because it belongs to the target.
- `x-forwarded-for` from the page is discarded and both `cf-connecting-ip` and
  `x-forwarded-for` are set from the address Cloudflare's edge recorded for the
  connection. The Worker keys its per-IP limits on exactly those two headers
  (`api/src/throttle.ts`, `ipSubject`), and forwarding a client-supplied value
  would let one caller spend another caller's budget, or make every customer
  share one bucket behind the proxy.

## The two things an operator sets

`API_ORIGIN` on the Pages project: the Worker's origin, no trailing slash, for
example `https://bills-calc-api.<account>.workers.dev`. Set it in the Pages
project's environment variables (Production and Preview separately) or in the
project's `wrangler.toml` under `[vars]`.

`API_PROXY_TOKEN` on the Pages project, and the same string as the Worker secret
`PROXY_TOKEN`. Cloudflare sets `cf-connecting-ip` on the Pages subrequest itself,
so the address the Function writes there is replaced by the proxy's own, and the
Worker cannot key a per-address limit on it (measured 2026-12-18: six failed
sign-ins from one visitor locked a second one out). With the token set, the
Function sends the visitor's address in `x-bills-client-ip` and the token in
`x-bills-proxy-token`, and `api/src/client-address.ts` believes the address only
when the token matches. Unset, nothing changes and the old behaviour stays.

There is no default on purpose: a proxy pointing at a guessed host is worse than
one that refuses to start. With `API_ORIGIN` unset the route answers 502 and logs
`api proxy: API_ORIGIN is not set on this Pages project`.

Wiring, since this repository is not the web project. Two placements, and they
are not the same directory:

- `functions/` goes at the **root of the Pages project**, the repository Cloudflare
  builds from, not inside the build output (`dist`, `build`, whatever the preset
  uses). Cloudflare's docs are explicit that a `functions/` directory inside the
  static root is not picked up.
- `_routes.json` goes in the **build output directory**, and the copy in this
  folder is what it should say: `include` `/v1/*` only. Without it every static
  asset request invokes the Function, which ends the unlimited free static
  requests on a project that otherwise has none.

The app's API base also becomes same-origin `/v1` instead of the Worker's absolute
URL. Nothing else about how the page calls the API changes.

## Tests

```
cd web-proxy && node --test test/proxy.test.mjs
```

No dependencies, no build step. `_routes.json` is checked by the same run: it has
to stay valid JSON with `version: 1` and `/v1/*` as its only include, because a
stray `/*` there silently puts every static asset back on the Function. The tests stand up a real local HTTP server as
the Worker and check the three things that matter: a POST body arrives byte for
byte, both `Set-Cookie` headers come back with their attributes intact, and the
client IP headers come from the connection rather than from what the page sent.
