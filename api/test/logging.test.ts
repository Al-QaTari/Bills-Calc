import { describe, expect, it } from 'vitest';
import { databaseErrorLog } from '../src/index';

/**
 * أ٠٨: a database failure reaches the log as its code, constraint and column,
 * and nothing else. The driver's message can hold an email or a row's values,
 * and the log ships to Cloudflare.
 */
describe('what a database failure may log', () => {
  it('keeps the code, the constraint and the column', () => {
    const log = databaseErrorLog({
      code: '23505',
      constraint: 'tbill_purchases_pkey',
      column: 'id',
      message: 'duplicate key value violates unique constraint for m@example.com',
      detail: 'Key (id)=(1) already exists.',
    });
    expect(log).toEqual({ code: '23505', constraint: 'tbill_purchases_pkey', column: 'id' });
    expect(JSON.stringify(log)).not.toContain('m@example.com');
  });

  it('says unknown for something that is not a database error', () => {
    expect(databaseErrorLog(new Error('boom'))).toEqual({ code: 'unknown' });
  });
  it('drops identifier-shaped metadata and all unapproved fields', () => {
    expect(databaseErrorLog({
      code: 'person@example.invalid', column: '5739167',
      constraint: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      message: '500000', accountId: 'not-kept',
    })).toEqual({ code: 'unknown' });
  });

});
