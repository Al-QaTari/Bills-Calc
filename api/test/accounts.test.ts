import { describe, expect, it } from 'vitest';
import { accountSummary, postgresAccounts } from '../src/accounts';
import type { Sql } from '../src/db';
import type { Account } from '../src/accounts';

/**
 * A stand-in for postgres.js: records the SQL each statement was built from, so a
 * test can see which writes happen without a database.
 */
function recordingSql(rows: unknown[] = []) {
  const statements: string[] = [];
  // The account id the transaction carries is plumbing, not one of the writes
  // under test, so it is not recorded.
  const record = (text: string) => {
    if (!text.startsWith('select set_config')) statements.push(text);
  };
  const tag = (strings: TemplateStringsArray) => {
    record(strings.join(' ? ').replace(/\s+/g, ' ').trim());
    return Promise.resolve(rows);
  };
  const sql = tag as unknown as Sql;
  (sql as unknown as { unsafe: unknown }).unsafe = (text: string) => {
    record(text.replace(/\s+/g, ' ').trim());
    return Promise.resolve(rows);
  };
  (sql as unknown as { begin: unknown }).begin = (fn: (tx: Sql) => Promise<unknown>) => fn(sql);
  return { sql, statements };
}

const ACCOUNT = '11111111-1111-1111-1111-111111111111';

function account(overrides: Partial<Account> = {}): Account {
  return {
    id: ACCOUNT,
    googleSub: 'sub-1',
    email: 'a@example.com',
    name: 'محمد',
    state: 'active',
    paidUntil: null,
    isAdmin: true,
    sessionVersion: 1,
    telegramChatId: null,
    notifyMarket: true,
    notifyMaturity: true,
    ...overrides,
  };
}

describe('recording a sign-in', () => {
  it('inserts the session, stamps the account, and prunes dead rows', async () => {
    const { sql, statements } = recordingSql();
    await postgresAccounts(sql).recordSession(ACCOUNT, '22222222-2222-2222-2222-222222222222', 'Flutter/3.24');

    // The generation bump (sql/049) comes first, in the same transaction, so a
    // committed sign-in cannot leave the snapshot counter behind. It runs inside a
    // savepoint: a database that has not run 049 yet must not turn a sign-in into a
    // 500, and only a savepoint keeps the transaction usable after a failed
    // statement.
    expect(statements.slice(0, 3)).toEqual([
      'savepoint snapshot_generation_guard',
      expect.stringContaining('snapshot_generation_bump'),
      'release savepoint snapshot_generation_guard',
    ]);
    expect(statements[3]).toContain('insert into sessions');
    expect(statements[4]).toContain('update accounts set last_login_at = now()');

    // Item 7(c): the sign-in itself leaves a security row in the centre, keyed by
    // the session so a retried sign-in cannot write it twice.
    const notice = statements[5]!;
    expect(notice).toContain('insert into notifications');
    expect(notice).toContain('dedupe_key');
    expect(notice).toContain('on conflict (account_id, dedupe_key)');

    // The prune is bounded: one account, dead rows only, at most 500 at a time.
    const prune = statements[6]!;
    expect(prune).toContain('delete from sessions');
    expect(prune).toContain("interval '7 days'");
    expect(prune).toContain('revoked_at is not null');
    expect(prune).toContain('limit 500');
    expect(prune).toContain('account_id =');
  });
});

describe('logging out everywhere', () => {
  it('bumps the version and marks the rows void in the same call', async () => {
    const { sql, statements } = recordingSql([{ session_version: 4 }]);
    const version = await postgresAccounts(sql).bumpSessionVersion(ACCOUNT);

    expect(version).toBe(4);
    // The device list and the sign-in count are in the snapshot, so the counter
    // moves in the same transaction as the version.
    expect(statements[1]).toContain('snapshot_generation_bump');
    expect(statements[3]).toContain('update accounts set session_version = session_version + 1');
    expect(statements[4]).toContain('update sessions set revoked_at = now()');
    expect(statements[4]).toContain('revoked_at is null');
  });
});

describe('what the account block says about the subscription', () => {
  /** Today on the Cairo calendar, plus `days`. */
  function cairoDayPlus(days: number): string {
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const [year, month, day] = today.split('-').map(Number) as [number, number, number];
    const shifted = new Date(Date.UTC(year, month - 1, day + days));
    return shifted.toISOString().slice(0, 10);
  }

  it('counts the days left on a paid subscription', () => {
    expect(accountSummary(account({ paidUntil: cairoDayPlus(10) })).paidDaysLeft).toBe(10);
    expect(accountSummary(account({ paidUntil: cairoDayPlus(1) })).paidDaysLeft).toBe(1);
    // Paid through today is 0 days left, not 1: the date is the last paid day.
    expect(accountSummary(account({ paidUntil: cairoDayPlus(0) })).paidDaysLeft).toBe(0);
    expect(accountSummary(account({ paidUntil: cairoDayPlus(-3) })).paidDaysLeft).toBe(-3);
  });

  it('says nothing rather than guessing when there is no paid date', () => {
    expect(accountSummary(account({ paidUntil: null })).paidDaysLeft).toBeNull();
  });

  it('keeps the fields the app already reads', () => {
    const summary = accountSummary(account({ paidUntil: '2026-12-31' }));
    expect(summary).toMatchObject({
      name: 'محمد',
      email: 'a@example.com',
      isAdmin: true,
      paidUntil: '2026-12-31',
      state: 'active',
    });
  });
});
