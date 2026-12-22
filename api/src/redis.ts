import type { Env } from './env';
import { logWorkerError } from './logging';

/**
 * Upstash Redis over its REST API.
 *
 * The Worker cannot open a socket to a Redis server, so it uses the same Upstash
 * database the Python side uses through its HTTP interface. Two values, both
 * Worker secrets: UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN. With
 * either missing every call here is a no-op and the API behaves exactly as it
 * does today, so nothing breaks before he sets them.
 *
 * Two rules hold everywhere in this file, because a cache that cannot tell "no
 * writes yet" from "I could not answer" hands a customer last minute's wallet:
 *
 *   1. A failure is never reported as a value. A read that did not arrive answers
 *      `null` (the caller stops using the cache for that request) and a bump that
 *      did not land says so, retries, and then logs.
 *   2. The generation is an opaque token, not a counter. A counter that is lost -
 *      an eviction, a flushed database, an expiry - starts again at zero and
 *      every copy written under zero before it becomes reachable again. A token
 *      that is lost is replaced by a new one, and nothing was ever written under
 *      the new one, so the old copies are unreachable instead of served.
 */

const TIMEOUT_MS = 800;

/** How long the generation token lives. Refreshed by every mint and every bump. */
export const GENERATION_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * How long this isolate refuses to serve a cached snapshot after a bump failed.
 *
 * A bump that did not land leaves the previous generation's copies readable until
 * their own twenty-second TTL runs out. The isolate that discovered the failure
 * stops reading the cache at all for this long, so the account it was serving is
 * answered from the database instead of from the copy it could not retire. Other
 * isolates cannot be told - there is nowhere to tell them from, which is the
 * failure itself - so this narrows the window rather than closing it, and the
 * twenty-second TTL closes the rest.
 */
const SUSPEND_AFTER_FAILURE_MS = 60_000;

let suspendedUntil = 0;

/** True while this isolate must not answer from the cache at all. */
export function cacheSuspended(): boolean {
  return Date.now() < suspendedUntil;
}

function endpoint(env: Env): { url: string; token: string } | null {
  const url = (env.UPSTASH_REDIS_REST_URL ?? '').trim().replace(/\/$/, '');
  const token = (env.UPSTASH_REDIS_REST_TOKEN ?? '').trim();
  if (url === '' || token === '') return null;
  return { url, token };
}

export function cacheEnabled(env: Env): boolean {
  return endpoint(env) !== null;
}

/**
 * One REST call, with the answer and whether it arrived kept apart.
 *
 * `ok: false` means the call did not produce a trustworthy answer: the network
 * failed, the request timed out, or Redis answered something that is not a 200.
 * A caller that cannot tell that apart from "the key holds nothing" is the defect
 * this shape exists to prevent.
 */
type Reply = { ok: true; result: unknown } | { ok: false };

async function call(env: Env, path: string, init: RequestInit = {}): Promise<Reply> {
  const target = endpoint(env);
  if (!target) return { ok: false };
  try {
    const response = await fetch(`${target.url}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${target.token}`,
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return { ok: false };
    const body = (await response.json()) as { result?: unknown } | null;
    return { ok: true, result: body?.result ?? null };
  } catch {
    // A cache that is down must never take the API with it. The failure is
    // returned, not swallowed into a value.
    return { ok: false };
  }
}

function text(reply: Reply): string | null {
  if (!reply.ok) return null;
  const value = reply.result;
  return typeof value === 'string' ? value.trim() : null;
}

export async function cacheGet(env: Env, key: string): Promise<string | null> {
  const reply = await call(env, `/get/${encodeURIComponent(key)}`);
  const value = text(reply);
  return value === null || value === '' ? null : value;
}

export async function cacheSet(env: Env, key: string, value: string, ttlSeconds: number): Promise<boolean> {
  const reply = await call(env, `/set/${encodeURIComponent(key)}?EX=${ttlSeconds}`, {
    method: 'POST',
    body: value,
    headers: { 'content-type': 'text/plain' },
  });
  return reply.ok;
}

export async function cacheDelete(env: Env, key: string): Promise<void> {
  await call(env, `/del/${encodeURIComponent(key)}`, { method: 'POST' });
}

/**
 * The snapshot key for one account, scoped to the rights it was built under and to
 * the generation of that account's data.
 *
 * Two things can make a cached copy wrong, and the key answers both:
 *
 * 1. The body carries the account's access (`readOnly` or `readWrite`, and the state
 *    behind it). A cached copy built before the Cairo midnight that ends a grace
 *    month would still say `readWrite` after it, so the key carries the Cairo day,
 *    the effective state and the paid date: a new day, a renewal or a suspension is
 *    a different key.
 * 2. The rows themselves. A reader can start before a write commits, finish after
 *    it, and publish what it read - a copy older than the write, living for its
 *    whole lifetime. The generation is replaced once per commit (below), so every
 *    entry written under the old generation is unreachable the moment the bump
 *    lands, and can only expire.
 *
 * One key per account and generation, never shared.
 */
export function snapshotKey(accountId: string, rights: string, generation: string | number): string {
  return `bills:snapshot:${accountId}:${rights}:${generation}`;
}

/** The token a write replaces: one per account, never shared. */
export function snapshotGenerationKey(accountId: string): string {
  return `bills:snapshot-generation:${accountId}`;
}

/**
 * A generation token. Opaque and unpredictable on purpose: it names a namespace,
 * and it is never a number that a lost key could restart.
 */
function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The generation a reader builds and looks up its key under.
 *
 * `null` means the cache is configured but this request could not learn the
 * generation. That is not zero: zero used to stand for both "no write has ever
 * happened" and "Redis did not answer", so a failed read looked exactly like a
 * fresh account and the copies written under zero were served as current. A
 * caller that gets `null` must answer from the database and store nothing.
 *
 * An absent key is handled the same way in the other direction. It can mean a new
 * account, and it can mean the key was evicted; both are answered by minting a
 * token nobody has written under yet, so a copy stored before the eviction is
 * unreachable rather than being read back as generation zero.
 */
export async function cacheGeneration(env: Env, accountId: string): Promise<string | null> {
  // No Redis: nothing is ever stored, so any key is as good as another and no
  // answer can be stale. This is the one case where a constant is honest.
  if (!cacheEnabled(env)) return '0';

  const key = snapshotGenerationKey(accountId);
  const path = encodeURIComponent(key);
  const read = await call(env, `/get/${path}`);
  if (!read.ok) return null;
  const current = text(read);
  if (current !== null && current !== '') return current;

  const minted = newToken();
  const mint = await call(env, `/set/${path}?NX&EX=${GENERATION_TTL_SECONDS}`, {
    method: 'POST',
    body: minted,
    headers: { 'content-type': 'text/plain' },
  });
  if (!mint.ok) return null;
  // `NX` lost the race: another request minted between the read and this write,
  // and its token is the current one. Read it back rather than guessing.
  if (mint.result === null) {
    const again = await call(env, `/get/${path}`);
    if (!again.ok) return null;
    const other = text(again);
    return other === null || other === '' ? null : other;
  }
  return minted;
}

/**
 * A write landed: replace this account's generation with a token nobody has
 * written under.
 *
 * Replacing instead of deleting is what closes the race. A delete can be undone by
 * a reader that started before the commit and stores its stale copy afterwards;
 * a new token cannot, because that reader stores under the generation it started
 * in, and every reader after the commit looks under the new one. The old entries
 * expire on their own twenty-second TTL.
 *
 * The answer is verified, not assumed. A `set` whose response was lost, a timeout,
 * a 500 - each of those used to be indistinguishable from a bump that landed, and
 * the copy it should have retired stayed readable. The write is repeated until the
 * value read back is the one that was written, and a bump that still cannot be
 * confirmed says so in the log and suspends this isolate's cache reads.
 */
export async function cacheBumpGeneration(env: Env, accountId: string): Promise<boolean> {
  if (!cacheEnabled(env)) return true;
  const path = encodeURIComponent(snapshotGenerationKey(accountId));

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const token = newToken();
    const wrote = await call(env, `/set/${path}?EX=${GENERATION_TTL_SECONDS}`, {
      method: 'POST',
      body: token,
      headers: { 'content-type': 'text/plain' },
    });
    if (!wrote.ok) continue;
    const read = await call(env, `/get/${path}`);
    if (!read.ok) continue;
    // The value read back is ours: the bump is durable and every copy written
    // under the previous token is unreachable. A different token means another
    // writer bumped at the same instant - its token retires the old copies just
    // as well - and the next attempt proves this one landed too.
    if (text(read) === token) return true;
  }

  logWorkerError('snapshot_generation_bump_failed');
  suspendedUntil = Date.now() + SUSPEND_AFTER_FAILURE_MS;
  return false;
}
