import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/errors';
import { isConnectionError, withAccount, type Sql } from '../src/db';

const ACCOUNT = '11111111-1111-1111-1111-111111111111';

function connectionError(code = 'CONNECTION_CLOSED', message = 'write CONNECTION_CLOSED x'): Error {
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
}

/** A transaction stub: the callback gets a tagged-template function, like postgres.js. */
function fakeSql(behaviour: { failTimes: number; error?: Error }) {
  let begins = 0;
  let remaining = behaviour.failTimes;
  const tx = (() => Promise.resolve([])) as unknown as Sql;
  const sql = {
    async begin<T>(fn: (t: unknown) => Promise<T>): Promise<T> {
      begins += 1;
      if (remaining > 0) {
        remaining -= 1;
        throw behaviour.error ?? connectionError();
      }
      return fn(tx);
    },
  } as unknown as Sql;
  return { sql, begins: () => begins };
}

describe('which failures count as a lost connection', () => {
  it('recognises the socket errors and the Postgres shutdown codes', () => {
    for (const code of ['CONNECTION_CLOSED', 'CONNECTION_ENDED', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', '57P01', '57P02', '57P03']) {
      expect(isConnectionError(connectionError(code, 'x'))).toBe(true);
    }
  });

  it('recognises the message shapes postgres.js produces', () => {
    expect(isConnectionError(new Error('write CONNECTION_CLOSED abcd.workers.alt:5432'))).toBe(true);
    expect(isConnectionError(new Error('Connection terminated unexpectedly'))).toBe(true);
    expect(isConnectionError(new Error('socket hang up'))).toBe(true);
  });

  it('never treats a real database error as a connection problem', () => {
    expect(isConnectionError(connectionError('23505', 'duplicate key value violates unique constraint'))).toBe(false);
    expect(isConnectionError(connectionError('42601', 'syntax error at or near "selct"'))).toBe(false);
    expect(isConnectionError(new Error('invalid input syntax for type uuid'))).toBe(false);
    expect(isConnectionError(null)).toBe(false);
  });
});

describe('retrying at the transaction boundary', () => {
  it('runs a read twice when the first attempt loses its connection', async () => {
    const fake = fakeSql({ failTimes: 1 });
    const result = await withAccount(fake.sql, ACCOUNT, async () => 'ok', { retry: true });
    expect(result).toBe('ok');
    expect(fake.begins()).toBe(2);
  });

  it('never replays a write that may already have committed', async () => {
    const fake = fakeSql({ failTimes: 1 });
    const attempt = withAccount(fake.sql, ACCOUNT, async () => 'inserted');
    await expect(attempt).rejects.toBeInstanceOf(ApiError);
    // The whole point: the transaction ran once, and was not run again.
    expect(fake.begins()).toBe(1);
    await expect(attempt).rejects.toMatchObject({ status: 503, code: 'db_connection_lost' });
  });

  it('gives up after one retry rather than hammering the database', async () => {
    const fake = fakeSql({ failTimes: 2 });
    await expect(
      withAccount(fake.sql, ACCOUNT, async () => 'ok', { retry: true }),
    ).rejects.toMatchObject({ status: 503, code: 'db_connection_lost' });
    expect(fake.begins()).toBe(2);
  });

  it('lets a real error through untouched, with no retry', async () => {
    const fake = fakeSql({ failTimes: 1, error: connectionError('23505', 'duplicate key') });
    await expect(
      withAccount(fake.sql, ACCOUNT, async () => 'ok', { retry: true }),
    ).rejects.toMatchObject({ code: '23505' });
    expect(fake.begins()).toBe(1);
  });

  it('does not retry a write that fails with a real error either', async () => {
    const fake = fakeSql({ failTimes: 1, error: connectionError('23503', 'foreign key violation') });
    await expect(withAccount(fake.sql, ACCOUNT, async () => 'ok')).rejects.toMatchObject({ code: '23503' });
    expect(fake.begins()).toBe(1);
  });
});
