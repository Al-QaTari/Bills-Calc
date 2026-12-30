/** Only fixed event codes and known SQL metadata belong in Worker logs. */
export type WorkerEvent = 'database_rejected' | 'database_disconnected' | 'uncaught_error'
  | 'code_counter_failed' | 'code_attempt_not_counted'
  | 'bill_replayed' | 'telegram_unreachable' | 'telegram_rejected' | 'telegram_rate_limited' | 'telegram_token_rejected' | 'telegram_blocked'
  | 'trash_purged' | 'trash_purge_failed'
  | 'subscriptions_expired' | 'subscriptions_expiring_warned' | 'subscription_sweep_failed'
  | 'expiry_alert_sent' | 'expiry_alert_failed' | 'expiry_alert_no_chat'
  | 'api_throttle_pruned' | 'api_throttle_prune_failed'
  | 'throttle_pruned' | 'throttle_prune_failed'
  | 'bill_exports_purged' | 'bill_exports_purge_failed'
  | 'telegram_path_secret_used'
  | 'snapshot_generation_missing'
  // A snapshot read depended on a column a later migration adds, and the column
  // was not there yet. The read is forgiven; the log line is what says the
  // migration is still owed.
  | 'snapshot_column_missing';

export function databaseErrorLog(error: unknown): Record<string, string> {
  const source = (error ?? {}) as { code?: unknown; constraint?: unknown; column?: unknown };
  const out: Record<string, string> = {
    code: typeof source.code === 'string' && /^[A-Z0-9_]{4,48}$/.test(source.code) ? source.code : 'unknown',
  };
  if (typeof source.constraint === 'string' && /^[a-z][a-z_]{0,62}$/.test(source.constraint)) {
    out.constraint = source.constraint;
  }
  if (typeof source.column === 'string' && /^[a-z][a-z_]{0,62}$/.test(source.column)) {
    out.column = source.column;
  }
  return out;
}

export function logWorkerError(event: WorkerEvent, databaseError?: unknown): void {
  console.error(event, databaseError === undefined ? {} : databaseErrorLog(databaseError));
}

/**
 * A fixed event code and counts, for the scheduled work that succeeds: how many
 * subscriptions lapsed, how many counter rows were pruned. Same rule as above -
 * codes and counts, never a row's contents.
 */
export function logWorkerEvent(event: WorkerEvent, detail: Record<string, number> = {}): void {
  console.log(event, detail);
}
