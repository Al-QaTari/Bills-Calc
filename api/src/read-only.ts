import { ApiError } from './errors';
import type { Env } from './env';

/**
 * The emergency brake: the site keeps answering reads, and stops writing.
 *
 * When something is wrong with the data - a bad deploy, a wrong bill, a migration
 * half applied - the useful move is to stop the writes immediately and keep the
 * site readable, so a customer can still see what he owns while nothing new lands.
 * Without a switch the only options were "leave it writing" or "take it down", and
 * taking it down means he cannot even look.
 *
 * `READ_ONLY_MODE=1` in the Worker's environment turns it on. Nothing else changes:
 * GET and HEAD go through, the auth routes go through (a person still has to be able
 * to sign in to read anything, and to sign out), and every other write is refused
 * with a 503 and a message the app can show as it is.
 *
 * The list is an allow-list of methods and paths, not a block-list, so a route added
 * later is refused by default rather than accidentally writable during an incident.
 */

/** Writes that stay open in read-only mode, because without them nobody can read. */
const ALLOWED_WRITES = new Set([
  'POST /v1/auth/google',
  'POST /v1/auth/code',
  'POST /v1/auth/logout',
  'POST /v1/auth/logout-all',
  'POST /v1/admin/refresh',
]);

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function readOnlyModeOn(env: Env): boolean {
  return (env.READ_ONLY_MODE ?? '').trim() === '1';
}

/**
 * Refuse a write while the brake is on. Throws; returns nothing when the request
 * may proceed. `path` is the normalised path the router matched, without a trailing
 * slash, so `/v1/ledger/bills/` and `/v1/ledger/bills` are the same entry.
 */
export function assertNotReadOnly(method: string, path: string, env: Env): void {
  if (!readOnlyModeOn(env)) return;
  const verb = method.toUpperCase();
  if (READ_METHODS.has(verb)) return;
  if (ALLOWED_WRITES.has(`${verb} ${path}`)) return;

  throw new ApiError(
    503,
    'read_only_mode',
    'الموقع في وضع القراءة فقط مؤقتًا: تقدر تشوف بياناتك وتصدّرها، وأي تعديل متوقف لحد ما يرجع.',
  );
}
