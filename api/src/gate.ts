import { ApiError } from './errors';
import type { Sql } from './db';
import type { Env } from './env';

/**
 * The switch that opens the customer surface.
 *
 * One row in `app_settings` (sql/039), read by this file and nowhere else. The
 * rule the whole API follows: a gate that cannot be read is CLOSED. A missing
 * table, a missing row, a failed query and a Worker deployed before its
 * migration all mean the same thing - nobody but the admin gets in.
 *
 * The environment variable MULTI_ACCOUNT_ENABLED is a brake, not the switch:
 * "0" forces the gate shut whatever the row says. It ships "1" in
 * wrangler.jsonc so the row is the thing that decides, and the brake exists for
 * the case where the database itself is what went wrong.
 */

export const GATE_KEY = 'multi_account_enabled';

/** Why the gate is where it is. Shown to the admin, never to a customer. */
export type GateSource = 'row' | 'missing' | 'unreadable' | 'brake';

export interface GateState {
  open: boolean;
  source: GateSource;
  /** When the row last moved, ISO-8601 UTC, or null when there is no row. */
  updatedAt: string | null;
  /** Which account moved it, or null (by hand in the Neon console). */
  updatedBy: string | null;
}

const CLOSED_UNREADABLE: GateState = { open: false, source: 'unreadable', updatedAt: null, updatedBy: null };
const CLOSED_MISSING: GateState = { open: false, source: 'missing', updatedAt: null, updatedBy: null };

/** True when the deployment brake is set to "0". Anything else lets the row decide. */
export function brakeClosed(env: Env): boolean {
  return (env.MULTI_ACCOUNT_ENABLED ?? '').trim() === '0';
}

/**
 * The state of the gate. Never throws: an unreadable gate is a closed gate, and
 * saying which of the two it was is the admin's business, not an error page.
 */
export async function readGate(sql: Sql, env: Env): Promise<GateState> {
  if (brakeClosed(env)) return { open: false, source: 'brake', updatedAt: null, updatedBy: null };
  try {
    const rows = await sql.unsafe<{ value: string; updated_at: string | null; updated_by: string | null }[]>(
      `select value,
              to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as updated_at,
              updated_by::text as updated_by
         from app_settings
        where key = $1`,
      [GATE_KEY],
    );
    const row = rows[0];
    if (!row) return CLOSED_MISSING;
    return {
      open: row.value === '1',
      source: 'row',
      updatedAt: row.updated_at ?? null,
      updatedBy: row.updated_by ?? null,
    };
  } catch {
    // No table (a Worker ahead of its migration), no permission, no connection:
    // all of it is "closed" and none of it is a 500 for a customer to read.
    return CLOSED_UNREADABLE;
  }
}

/**
 * Refuses with the app's own sentence unless the gate is open.
 *
 * A gate that could not be READ is not a gate that is closed: the database is
 * down, and answering 403 «multi_account_disabled» told the customer the feature
 * was switched off while the truth was an outage (row 45). 503, so the app can
 * say «حاول بعد لحظات» and retry.
 */
export function gateRefusal(gate: GateState): ApiError | null {
  // Row 45: one rule, one place. The admin routes learned that an unreadable gate
  // is an outage and answered 503; requireSession and the sign-in route still
  // answered 403 «multi_account_disabled», which told a customer the feature was
  // switched off while the truth was that the database could not be read. Both
  // paths ask this function now, so they cannot drift apart again.
  if (gate.source === 'unreadable') {
    return new ApiError(503, 'db_unavailable', 'تعذّر الوصول إلى قاعدة البيانات الآن. حاول بعد لحظات.');
  }
  if (!gate.open) {
    return new ApiError(403, 'multi_account_disabled', 'تعدد الحسابات متوقف حاليًا في هذا الإصدار.');
  }
  return null;
}

export async function assertGateOpen(sql: Sql, env: Env): Promise<GateState> {
  const gate = await readGate(sql, env);
  const refusal = gateRefusal(gate);
  if (refusal !== null) throw refusal;
  return gate;
}

/**
 * Moves the switch. Runs inside the admin's own transaction, so the database's
 * set_app_setting can see who is asking and refuse anyone who is not the admin.
 *
 * Opening while the deployment brake is closed is refused instead of silently
 * writing a row that would never take effect: the answer has to be the truth
 * about what the API will do next.
 */
export async function writeGate(tx: Sql, env: Env, open: boolean, actorId: string): Promise<void> {
  if (brakeClosed(env)) {
    throw new ApiError(
      409,
      'gate_brake_closed',
      'المفتاح مقفول من إعدادات النشر (MULTI_ACCOUNT_ENABLED=0). غيّره إلى 1 وانشر أولًا.',
    );
  }
  await tx.unsafe(`select set_app_setting($1, $2, $3::uuid)`, [GATE_KEY, open ? '1' : '0', actorId]);
}

/**
 * The same read, inside a transaction that is already doing other work.
 *
 * A failed statement aborts the whole Postgres transaction, so a plain read of a
 * table that may not exist yet would take the caller's work down with it.
 * `to_regclass` answers "does it exist" without touching it, which is the only
 * question here that can fail; the row read after it cannot miss.
 */
export async function readGateInTransaction(tx: Sql, env: Env): Promise<GateState> {
  if (brakeClosed(env)) return { open: false, source: 'brake', updatedAt: null, updatedBy: null };
  try {
    const rows = await tx.unsafe<{ present: boolean }[]>(
      `select to_regclass('public.app_settings') is not null as present`,
    );
    if (!rows[0]?.present) return CLOSED_MISSING;
  } catch {
    return CLOSED_UNREADABLE;
  }
  return readGate(tx, env);
}
