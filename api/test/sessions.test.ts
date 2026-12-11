import { describe, expect, it } from 'vitest';
import { SESSION_TTL_DAYS, summarizeSessions, type SessionRecord } from '../src/session';

const NOW = new Date('2026-12-11T12:00:00Z');
const HOUR = 3_600_000;

/** A sign-in row, `hoursAgo` hours before NOW. */
function signIn(id: string, hoursAgo: number, userAgent: string | null = 'Flutter/3.24 (dart:io)', revokedAt: string | null = null): SessionRecord {
  return {
    id,
    userAgent,
    createdAt: new Date(NOW.getTime() - hoursAgo * HOUR).toISOString(),
    revokedAt,
  };
}

describe('how many devices, from a list of sign-ins', () => {
  it('counts one device that signed in five times as one device', () => {
    const rows = [signIn('s1', 1), signIn('s2', 2), signIn('s3', 3), signIn('s4', 4), signIn('s5', 5)];
    const summary = summarizeSessions(rows, { now: NOW, currentSessionId: 's1' });
    expect(summary.devicesCount).toBe(1);
    // The count cannot answer "how many sign-ins are live", so it says both.
    expect(summary.sessionsCount).toBe(5);
  });

  it('counts two different user agents as two devices', () => {
    const rows = [signIn('s1', 1, 'Flutter/3.24 (dart:io)'), signIn('s2', 2, 'Mozilla/5.0 (iPhone)')];
    expect(summarizeSessions(rows, { now: NOW }).devicesCount).toBe(2);
  });

  it('does not count a voided session', () => {
    const rows = [
      signIn('s1', 1),
      signIn('s2', 2),
      signIn('s3', 3, 'Mozilla/5.0 (Macintosh)', '2026-12-11T11:00:00Z'),
    ];
    const summary = summarizeSessions(rows, { now: NOW, currentSessionId: 's1' });
    expect(summary.devicesCount).toBe(1);
    expect(summary.sessionsCount).toBe(2);
  });

  it('does not count a session older than the lifetime', () => {
    const justInside = signIn('s1', 24 * SESSION_TTL_DAYS - 1, 'Flutter/3.24 (dart:io)');
    const justOutside = signIn('s2', 24 * SESSION_TTL_DAYS + 1, 'Mozilla/5.0 (Windows)');
    const summary = summarizeSessions([justInside, justOutside], { now: NOW });
    expect(summary.devicesCount).toBe(1);
    expect(summary.sessionsCount).toBe(1);
  });

  it('drops everything once a logout-everywhere has voided the rows', () => {
    const revokedAt = '2026-12-11T11:30:00Z';
    const rows = [signIn('s1', 1, 'a', revokedAt), signIn('s2', 2, 'b', revokedAt), signIn('s3', 3, 'c', revokedAt)];
    const summary = summarizeSessions(rows, { now: NOW, currentSessionId: 's1' });
    expect(summary).toEqual({ devicesCount: 0, sessionsCount: 0, lastLoginAt: null });
  });

  it('reports the previous login, not this one', () => {
    const rows = [signIn('current', 1), signIn('older', 30)];
    expect(summarizeSessions(rows, { now: NOW, currentSessionId: 'current' }).lastLoginAt).toBe(
      rows[1]!.createdAt,
    );
    // Without a current session id the newest row is assumed to be this one.
    expect(summarizeSessions(rows, { now: NOW }).lastLoginAt).toBe(rows[1]!.createdAt);
  });

  it('does not let a voided row become the previous login', () => {
    const rows = [signIn('current', 1), signIn('voided', 2, 'x', '2026-12-11T11:00:00Z'), signIn('older', 40)];
    expect(summarizeSessions(rows, { now: NOW, currentSessionId: 'current' }).lastLoginAt).toBe(
      rows[2]!.createdAt,
    );
  });

  it('does not care what order the rows arrive in', () => {
    const rows = [signIn('s3', 3), signIn('s1', 1), signIn('s2', 2)];
    expect(summarizeSessions(rows, { now: NOW, currentSessionId: 's1' }).lastLoginAt).toBe(rows[2]!.createdAt);
  });

  it('treats a missing user agent as one unknown device, not one per sign-in', () => {
    const rows = [signIn('s1', 1, null), signIn('s2', 2, null), signIn('s3', 3, '  ')];
    expect(summarizeSessions(rows, { now: NOW }).devicesCount).toBe(1);
  });

  it('has nothing to say about an account that never signed in', () => {
    expect(summarizeSessions([], { now: NOW })).toEqual({
      devicesCount: 0,
      sessionsCount: 0,
      lastLoginAt: null,
    });
  });
});
