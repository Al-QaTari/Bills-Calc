/**
 * Wire-level proof: the cookies leave the proxy as two separate Set-Cookie
 * header lines, not one merged value, and the Origin header reaches the Worker
 * as the page sent it.
 *
 * The first file proves the Headers object is intact; this one proves the bytes
 * on the socket are. A single merged "a=1; Path=/, b=2; Path=/" line would pass
 * a Headers check in some runtimes and still break the browser.
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect } from "node:net";
import { after, before, test } from "node:test";

import { onRequest } from "../functions/v1/[[path]].js";

let upstream;
let site;
let apiOrigin;

function listen(handler) {
  const server = createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

before(async () => {
  upstream = await listen((req, res) => {
    req.resume();
    req.on("end", () => {
      res.statusCode = 200;
      res.setHeader("content-type", "text/plain");
      res.setHeader("set-cookie", [
        "bc_session=abc123; Path=/; HttpOnly; Secure; SameSite=Lax",
        "bc_refresh=def456; Path=/v1; HttpOnly; Secure; SameSite=Strict",
      ]);
      res.end(`origin=${req.headers.origin || ""};xff=${req.headers["x-forwarded-for"] || ""}`);
    });
  });
  apiOrigin = `http://127.0.0.1:${upstream.address().port}`;

  // Stands in for the Pages runtime: turn the socket request into a Request,
  // call the function, write the Response back the way the platform would.
  site = await listen((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      const request = new Request(`https://bills-calc-web.pages.dev${req.url}`, {
        method: req.method,
        headers: req.headers,
        body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
      });
      const response = await onRequest({ request, env: { API_ORIGIN: apiOrigin } });
      const out = {};
      for (const [key, value] of response.headers) {
        if (key.toLowerCase() !== "set-cookie") out[key] = value;
      }
      // An array value here becomes one header line per cookie, which is what a
      // browser needs: one Set-Cookie line each, never a comma-joined pair.
      out["set-cookie"] = response.headers.getSetCookie();
      res.writeHead(response.status, out);
      res.end(Buffer.from(await response.arrayBuffer()));
    });
  });
});

after(() => {
  upstream.close();
  site.close();
});

function rawRequest(path, extraHeaders = "") {
  return new Promise((resolve, reject) => {
    const socket = connect(site.address().port, "127.0.0.1", () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: bills-calc-web.pages.dev\r\nConnection: close\r\n${extraHeaders}\r\n`,
      );
    });
    let raw = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      raw += chunk;
    });
    socket.on("end", () => resolve(raw));
    socket.on("error", reject);
  });
}

test("two Set-Cookie header lines reach the browser, unmerged and unchanged", async () => {
  const raw = await rawRequest("/v1/auth/login");
  const lines = raw.split("\r\n").filter((line) => /^set-cookie:/i.test(line));
  assert.deepEqual(lines.map((line) => line.trim()), [
    "set-cookie: bc_session=abc123; Path=/; HttpOnly; Secure; SameSite=Lax",
    "set-cookie: bc_refresh=def456; Path=/v1; HttpOnly; Secure; SameSite=Strict",
  ]);
});

test("the page's Origin reaches the Worker, so its CORS check still sees it", async () => {
  const raw = await rawRequest("/v1/feed", "Origin: https://bills-calc-web.pages.dev\r\n");
  assert.match(raw, /origin=https:\/\/bills-calc-web\.pages\.dev/);
});
