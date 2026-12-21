// Smoke test against a running Worker (wrangler dev or the staging deploy).
//   node scripts/smoke.mjs https://bills-calc-api-staging.<subdomain>.workers.dev
// Checks only what needs no sign-in: liveness, refusal without a token, refusal
// of a forged token, unknown route, and that the CORS preflight is not open to
// an arbitrary origin. The signed-in path is covered by test/pglite.snapshot.test.ts.
const base = (process.argv[2] ?? '').replace(/\/$/, '');
if (!base) { console.error('usage: node scripts/smoke.mjs <base-url>'); process.exit(2); }
let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`); }
  catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message}`); }
}
const must = (cond, text) => { if (!cond) throw new Error(text); };

await check('health answers ok without the database', async () => {
  const res = await fetch(`${base}/v1/health`);
  must(res.status === 200, `status ${res.status}`);
  const body = await res.json();
  must(body.status === 'ok' && body.service === 'bills-calc-api', 'unexpected body');
});
await check('the database answers (readiness, not just liveness)', async () => {
  // Row 19: /v1/health never opens a connection, so it cannot see a bad DB_URL, a
  // suspended project or a missing migration. This one runs a statement.
  //
  // A version published a second ago can still be answered by the previous one on
  // the workers.dev hostname for a few seconds, and a brand-new route reads as 404
  // while that lasts. So this check waits for the answer instead of calling the
  // deploy broken on the first second of it: 30 seconds, then it is a real failure.
  const deadline = Date.now() + 30_000;
  let last = 'no attempt';
  for (;;) {
    const res = await fetch(`${base}/v1/health/db`);
    const body = await res.json().catch(() => ({}));
    if (res.status === 200 && body.database === 'ok') return;
    last = `status ${res.status} ${JSON.stringify(body)}`;
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
  throw new Error(last);
});
await check('snapshot without a token is 401', async () => {
  const res = await fetch(`${base}/v1/snapshot`);
  must(res.status === 401, `status ${res.status}`);
});
await check('snapshot with a forged token is 401', async () => {
  const res = await fetch(`${base}/v1/snapshot`, { headers: { authorization: 'Bearer not.a.token' } });
  must(res.status === 401, `status ${res.status}`);
});
await check('admin route without a token is 401', async () => {
  const res = await fetch(`${base}/v1/admin/fees`);
  must(res.status === 401, `status ${res.status}`);
});
await check('unknown route is 404', async () => {
  const res = await fetch(`${base}/v1/nope`);
  must(res.status === 404, `status ${res.status}`);
});
await check('preflight does not echo a foreign origin', async () => {
  const res = await fetch(`${base}/v1/snapshot`, {
    method: 'OPTIONS',
    headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' },
  });
  must(res.headers.get('access-control-allow-origin') !== 'https://evil.example', 'foreign origin echoed');
});
process.exit(failed === 0 ? 0 : 1);
