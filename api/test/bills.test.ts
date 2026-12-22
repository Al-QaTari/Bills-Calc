import { describe, expect, it } from 'vitest';
import { ApiError, mapDatabaseError } from '../src/errors';
import { parseBillId } from '../src/handlers/ledger';

describe('a bill id from the path', () => {
  it('takes the integer the snapshot hands out', () => {
    expect(parseBillId('17')).toBe(17);
    expect(parseBillId('1')).toBe(1);
    expect(parseBillId('2147483647')).toBe(2147483647);
  });

  it('treats anything else as a bill that does not exist', () => {
    for (const bad of ['0', '-1', '1.5', 'abc', '17a', '', '2147483648', '99999999999']) {
      expect(() => parseBillId(bad)).toThrowError(ApiError);
      try {
        parseBillId(bad);
      } catch (error) {
        expect((error as ApiError).status).toBe(404);
        expect((error as ApiError).code).toBe('bill_not_found');
      }
    }
  });

  it('no longer demands a uuid, which the table never had', () => {
    // The old check rejected every real bill number with a 404.
    expect(() => parseBillId('17')).not.toThrow();
  });
});

describe('a database refusal, said plainly', () => {
  it('answers a stable code, and keeps the column out of the response (row 56)', () => {
    const error = Object.assign(
      new Error('null value in column "fees_confirmed" of relation "tbill_purchases" violates not-null constraint'),
      { code: '23502', column: 'fees_confirmed' },
    );
    const mapped = mapDatabaseError(error)!;
    expect(mapped.status).toBe(500);
    expect(mapped.code).toBe('db_not_null');
    // The schema's own names go to the log, never into the answer (row 56).
    expect(mapped.message).not.toContain('fees_confirmed');
    expect(mapped.extra).toEqual({});
  });

  it('still finds the column when the driver only puts it in the message', () => {
    const mapped = mapDatabaseError({
      code: '23502',
      message: 'null value in column "id" of relation "tbill_purchases" violates not-null constraint',
    })!;
    expect(mapped.code).toBe('db_not_null');
    expect(mapped.message).not.toContain('id');
  });

  it('reports a duplicate as a conflict, not as a crash', () => {
    const mapped = mapDatabaseError({
      code: '23505',
      message: 'duplicate key value violates unique constraint "tbill_purchases_pkey"',
      constraint: 'tbill_purchases_pkey',
    })!;
    expect(mapped.status).toBe(409);
    expect(mapped.code).toBe('db_conflict');
    expect(mapped.message).not.toContain('tbill_purchases_pkey');
  });

  it('leaves every other error alone', () => {
    expect(mapDatabaseError(new Error('boom'))).toBeNull();
    expect(mapDatabaseError({ code: '42601', message: 'syntax error' })).toBeNull();
    expect(mapDatabaseError({ code: '23503' })).toBeNull();
    expect(mapDatabaseError(null)).toBeNull();
    expect(mapDatabaseError(undefined)).toBeNull();
  });
});
