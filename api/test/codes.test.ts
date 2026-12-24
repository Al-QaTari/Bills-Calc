import { describe, expect, it } from 'vitest';
import {
  CODE_MAX_ATTEMPTS,
  CODE_TTL_HOURS,
  assertCodeTtlHours,
  claimCode,
  codeState,
  generateCode,
  hashCode,
  type CodeRow,
} from '../src/codes';

const SECRET = 'test-secret-not-the-real-one-0123456789';
const ACCOUNT = '11111111-1111-1111-1111-111111111111';
const NOW = new Date('2026-12-11T09:00:00Z');

async function row(overrides: Partial<CodeRow> = {}): Promise<CodeRow> {
  return {
    id: 'c1',
    accountId: ACCOUNT,
    codeHash: await hashCode('123456', ACCOUNT, SECRET),
    issuedAt: '2026-12-10T09:00:00Z',
    expiresAt: '2026-12-12T09:00:00Z',
    usedAt: null,
    revokedAt: null,
    attempts: 0,
    grantDays: 30,
    ...overrides,
  };
}

describe('code generation', () => {
  it('is always six digits, never starting with zero', () => {
    for (let i = 0; i < 200; i += 1) {
      const code = generateCode();
      expect(code).toMatch(/^\d{6}$/);
      expect(Number(code)).toBeGreaterThanOrEqual(100000);
    }
  });

  it('does not repeat itself over a few thousand draws', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i += 1) seen.add(generateCode());
    expect(seen.size).toBeGreaterThan(1900);
  });
});

describe('code hashing', () => {
  it('is stable for the same account and code', async () => {
    expect(await hashCode('123456', ACCOUNT, SECRET)).toBe(await hashCode('123456', ACCOUNT, SECRET));
  });

  it('differs for another account, so a code cannot be replayed', async () => {
    const other = await hashCode('123456', '22222222-2222-2222-2222-222222222222', SECRET);
    expect(other).not.toBe(await hashCode('123456', ACCOUNT, SECRET));
  });

  it('never stores the code itself', async () => {
    const hash = await hashCode('123456', ACCOUNT, SECRET);
    expect(hash).not.toContain('123456');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('claiming', () => {
  it('accepts the right code', async () => {
    expect(await claimCode(await row(), '123456', SECRET, NOW)).toEqual({ ok: true });
  });

  it('rejects a wrong code and counts the attempt', async () => {
    const result = await claimCode(await row(), '654321', SECRET, NOW);
    expect(result).toMatchObject({ ok: false, code: 'code_invalid', burn: false });
  });

  it('burns the code on the fifth wrong guess', async () => {
    const result = await claimCode(await row({ attempts: CODE_MAX_ATTEMPTS - 1 }), '000000', SECRET, NOW);
    expect(result).toMatchObject({ ok: false, code: 'code_invalid', burn: true });
  });

  it('refuses a burned code even when the right digits arrive', async () => {
    const result = await claimCode(await row({ attempts: CODE_MAX_ATTEMPTS }), '123456', SECRET, NOW);
    expect(result).toMatchObject({ ok: false, code: 'too_many_attempts' });
  });

  it('refuses an expired code', async () => {
    const result = await claimCode(await row({ expiresAt: '2026-12-11T08:59:00Z' }), '123456', SECRET, NOW);
    expect(result).toMatchObject({ ok: false, code: 'code_expired' });
  });

  it('refuses a code that was already used', async () => {
    const result = await claimCode(await row({ usedAt: '2026-12-11T08:00:00Z' }), '123456', SECRET, NOW);
    expect(result).toMatchObject({ ok: false, code: 'code_used' });
  });

  it('refuses a revoked code', async () => {
    const result = await claimCode(await row({ revokedAt: '2026-12-11T08:00:00Z' }), '123456', SECRET, NOW);
    expect(result).toMatchObject({ ok: false, code: 'code_revoked' });
  });

  it('says so when there is no code at all', async () => {
    expect(await claimCode(null, '123456', SECRET, NOW)).toMatchObject({ ok: false, code: 'code_missing' });
  });

  it('reports state plainly', async () => {
    expect(codeState(await row(), NOW)).toBe('active');
    expect(codeState(await row({ usedAt: '2026-12-11T08:00:00Z' }), NOW)).toBe('used');
    expect(codeState(await row({ revokedAt: '2026-12-11T08:00:00Z' }), NOW)).toBe('revoked');
    expect(codeState(await row({ expiresAt: '2026-12-11T08:59:00Z' }), NOW)).toBe('expired');
    expect(codeState(await row({ attempts: 5 }), NOW)).toBe('burned');
  });
});

describe('how long a code lasts: one hour, and no choice', () => {
  it('is one hour when nothing is asked for', () => {
    expect(CODE_TTL_HOURS).toBe(1);
    expect(assertCodeTtlHours(undefined)).toBe(1);
    expect(assertCodeTtlHours(null)).toBe(1);
  });

  it('ignores whatever an older app asks for, instead of refusing it', () => {
    // The screen used to offer a day, a week, a month, three, six and a year. An
    // app built before his decision still sends one of those, and a screen must not
    // break over a choice that no longer exists - so the value is read and ignored.
    for (const asked of [24, 168, 720, 2160, 4320, 8760, '168', 0, -5, 1.5, 'abc']) {
      expect(assertCodeTtlHours(asked)).toBe(1);
    }
  });
});

describe('أ١٠: the code generator does not lean on the modulo bias', () => {
  it('always draws inside the six-digit range', () => {
    for (let i = 0; i < 500; i += 1) {
      const code = generateCode();
      expect(code).toMatch(/^[1-9]\d{5}$/);
      expect(Number(code)).toBeGreaterThanOrEqual(100000);
      expect(Number(code)).toBeLessThanOrEqual(999999);
    }
  });

  it('spreads across the whole range, not the low end', () => {
    const buckets = new Array<number>(9).fill(0);
    for (let i = 0; i < 900; i += 1) {
      const bucket = Math.floor((Number(generateCode()) - 100000) / 100000);
      buckets[bucket] = (buckets[bucket] ?? 0) + 1;
    }
    // Every bucket gets something: with the old modulo bias the top one was
    // systematically short.
    expect(buckets.every((count) => count > 40)).toBe(true);
  });
});
