import { describe, expect, it } from 'vitest';
import {
  CODE_MAX_ATTEMPTS,
  CODE_TTL_HOURS,
  CODE_TTL_MAX_HOURS,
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

describe('how long a code lasts, when he chooses', () => {
  it('defaults to one day when nothing is asked for', () => {
    expect(assertCodeTtlHours(undefined)).toBe(CODE_TTL_HOURS);
    expect(assertCodeTtlHours(null)).toBe(24);
  });

  it('takes the choices the screen offers, in hours', () => {
    // 1 day, 1 week, 1 month, 3 months, 6 months, 1 year.
    for (const hours of [24, 168, 720, 2160, 4320, 8760]) {
      expect(assertCodeTtlHours(hours)).toBe(hours);
    }
    expect(assertCodeTtlHours(168)).toBe(168);
    // A numeric string is accepted rather than treated as a client bug.
    expect(assertCodeTtlHours('168')).toBe(168);
  });

  it('holds the bounds at each edge', () => {
    expect(assertCodeTtlHours(1)).toBe(1);
    // One year is the ceiling, and it is a real choice, not a limit to stay under.
    expect(CODE_TTL_MAX_HOURS).toBe(8760);
    expect(assertCodeTtlHours(8760)).toBe(8760);
    expect(assertCodeTtlHours(CODE_TTL_MAX_HOURS)).toBe(CODE_TTL_MAX_HOURS);
    // 2160 is three months now: an ordinary choice, nowhere near the ceiling.
    expect(assertCodeTtlHours(2160)).toBe(2160);
  });

  it('refuses less than an hour, more than a year, and anything that is not whole hours', () => {
    expect(() => assertCodeTtlHours(0)).toThrowError(/ساعة واحدة/);
    expect(() => assertCodeTtlHours(-5)).toThrowError(/ساعة واحدة/);
    expect(() => assertCodeTtlHours(8761)).toThrowError(/سنة واحدة/);
    expect(() => assertCodeTtlHours(CODE_TTL_MAX_HOURS + 1)).toThrowError(/سنة واحدة/);
    // Ten years, which is what a client bug would send.
    expect(() => assertCodeTtlHours(87600)).toThrowError(/سنة واحدة/);
    expect(() => assertCodeTtlHours(1.5)).toThrowError(/عددًا صحيحًا/);
    expect(() => assertCodeTtlHours('two days')).toThrowError(/عددًا صحيحًا/);
    expect(() => assertCodeTtlHours({ hours: 3 })).toThrowError(/عددًا صحيحًا/);
    expect(() => assertCodeTtlHours(Number.NaN)).toThrowError(/عددًا صحيحًا/);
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
