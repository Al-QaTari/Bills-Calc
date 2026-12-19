/**
 * The passthrough proof for the /v1 proxy.
 *
 * Runs against a real local HTTP server standing in for the Worker, with no
 * dependencies: node --test web-proxy/test/proxy.test.mjs
 *
 * What it pins, in the order the requirements were given:
 * 1. every method and the request body arrive unchanged;
 * 2. the response comes back unchanged, Set-Cookie included, with both cookies
 *    and their attributes intact and not rewritten;
 * 3. the client IP reaches the Worker from the real connection, and a spoofed
 *    x-forwarded-for from the page is dropped rather than forwarded.
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";

import { onRequest } from "../functions/v1/[[path]].js";

/** Stand-in for the Worker: records what it saw and answers with two cookies. */
function startUpstream() {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      });
      res.statusCode = 201;
      res.setHeader("content-type", "application/json");
      res.setHeader("set-cookie", [
        "bc_session=abc123; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800",
        "bc_refresh=def456; Path=/v1; HttpOnly; Secure; SameSite=Strict",
      ]);
      res.end(JSON.stringify({ ok: true, echo: body }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, seen, origin: `http://127.0.0.1:${port}` });
    });
  });
}

let upstream;

before(async () => {
  upstream = await startUpstream();
});

after(() => {
  upstream.server.close();
});

function call(path, init, env = { API_ORIGIN: upstream.origin }) {
  const request = new Request(`https://bills-calc-web.pages.dev${path}`, init);
  return onRequest({ request, env });
}

test("a GET is forwarded with the same path and query, and the body comes back untouched", async () => {
  upstream.seen.length = 0;
  const response = await call("/v1/feed?limit=10", {
    method: "GET",
    headers: { "cf-connecting-ip": "203.0.113.7" },
  });
  assert.equal(upstream.seen[0].method, "GET");
  assert.equal(upstream.seen[0].url, "/v1/feed?limit=10");
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { ok: true, echo: "" });
});

test("a POST body arrives byte for byte, method included", async () => {
  upstream.seen.length = 0;
  const payload = JSON.stringify({ faceValue: 250000, yield: 26.125, note: "شراء" });
  const response = await call("/v1/bills", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.7",
      "idempotency-key": "abc-123",
    },
    body: payload,
  });
  assert.equal(upstream.seen[0].method, "POST");
  assert.equal(upstream.seen[0].body, payload);
  assert.equal(upstream.seen[0].headers["content-type"], "application/json");
  assert.equal(upstream.seen[0].headers["idempotency-key"], "abc-123");
  assert.deepEqual(await response.json(), { ok: true, echo: payload });
});

test("every method goes through, not only GET and POST", async () => {
  for (const method of ["PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
    upstream.seen.length = 0;
    await call("/v1/bills/1", {
      method,
      headers: { "cf-connecting-ip": "203.0.113.7" },
      body: ["PUT", "PATCH", "DELETE", "OPTIONS"].includes(method) ? "x" : undefined,
    });
    assert.equal(upstream.seen[0].method, method, method);
  }
});

test("both Set-Cookie headers survive with their attributes", async () => {
  const response = await call("/v1/auth/login", {
    method: "POST",
    headers: { "cf-connecting-ip": "203.0.113.7", "content-type": "application/json" },
    body: "{}",
  });
  const cookies = response.headers.getSetCookie();
  assert.deepEqual(cookies, [
    "bc_session=abc123; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800",
    "bc_refresh=def456; Path=/v1; HttpOnly; Secure; SameSite=Strict",
  ]);
});

test("the client IP is the real connection, and a spoofed x-forwarded-for is dropped", async () => {
  upstream.seen.length = 0;
  await call("/v1/feed", {
    method: "GET",
    headers: {
      "cf-connecting-ip": "203.0.113.7",
      "x-forwarded-for": "1.2.3.4, 5.6.7.8",
    },
  });
  const headers = upstream.seen[0].headers;
  assert.equal(headers["cf-connecting-ip"], "203.0.113.7");
  assert.equal(headers["x-forwarded-for"], "203.0.113.7");
});

test("with no cf-connecting-ip the spoofed header is still not forwarded", async () => {
  upstream.seen.length = 0;
  await call("/v1/feed", {
    method: "GET",
    headers: { "x-forwarded-for": "1.2.3.4" },
  });
  assert.equal(upstream.seen[0].headers["x-forwarded-for"], undefined);
});

test("a redirect from the Worker is handed to the browser, not followed", async () => {
  const original = upstream.server.listeners("request")[0];
  upstream.server.removeAllListeners("request");
  upstream.server.on("request", (req, res) => {
    res.statusCode = 302;
    res.setHeader("location", "https://example.invalid/next");
    res.end();
  });
  try {
    const response = await call("/v1/anything", {
      method: "GET",
      headers: { "cf-connecting-ip": "203.0.113.7" },
    });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), "https://example.invalid/next");
  } finally {
    upstream.server.removeAllListeners("request");
    upstream.server.on("request", original);
  }
});

test("no API_ORIGIN means it refuses instead of guessing a host", async () => {
  const response = await call("/v1/feed", { method: "GET" }, {});
  assert.equal(response.status, 502);
});

test("_routes.json sends only /v1 to the Function, so static assets stay static", async () => {
  const { readFile } = await import("node:fs/promises");
  const raw = await readFile(new URL("../_routes.json", import.meta.url), "utf8");
  const routes = JSON.parse(raw);
  assert.equal(routes.version, 1);
  assert.deepEqual(routes.include, ["/v1/*"]);
  assert.deepEqual(routes.exclude, []);
});

test("the visitor's address travels in x-bills-client-ip, and the page cannot choose it", async () => {
  upstream.seen.length = 0;
  await call(
    "/v1/feed",
    {
      method: "GET",
      headers: {
        "cf-connecting-ip": "203.0.113.7",
        "x-bills-client-ip": "10.0.0.9",
        "x-bills-proxy-token": "not-the-token",
      },
    },
    { API_ORIGIN: upstream.origin, API_PROXY_TOKEN: "s3cret" },
  );
  assert.equal(upstream.seen[0].headers["x-bills-client-ip"], "203.0.113.7");
  assert.equal(upstream.seen[0].headers["x-bills-proxy-token"], "s3cret");
});

test("without API_PROXY_TOKEN no token header is sent, and the address header alone decides nothing", async () => {
  upstream.seen.length = 0;
  await call("/v1/feed", {
    method: "GET",
    headers: { "cf-connecting-ip": "203.0.113.7", "x-bills-proxy-token": "forged" },
  });
  assert.equal(upstream.seen[0].headers["x-bills-proxy-token"], undefined);
  assert.equal(upstream.seen[0].headers["x-bills-client-ip"], "203.0.113.7");
});
