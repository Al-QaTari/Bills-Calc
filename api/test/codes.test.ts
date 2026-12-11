import { describe, expect, it } from 'vitest';
import { signSession } from '../src/session';
import { postCode } from '../src/handlers/code';
import { approveRequest, rejectRequest } from '../src/handlers/admin';
import { assertCodeShape, hashCode, randomCode } from '../src/codes';
import type { ClaimResult, CodeStore } from '../src/codes';
import type { Account } from '../src/accounts';
import type { Env } from '../src/env';

const baseEnv = {
  GOOGLE_CLIENT_ID: 'test-client-id',
  ALLOWED_ORIGINS: 'https://al-qatari.github.io',
  SESSION_SECRET: 'test-secret-not-the-real-one-0123456789',
  ADMIN_GOOGLE_SUB: 'admin-sub',
} as unknown as Env;

const envOff = { ...baseEnv, MULTI_ACCOUNT_ENABLED: '0' } as Env;
const envOn = { ...baseEnv, MULTI_ACCOUNT_ENABLED: '1' } as Env;

const admin: Account = {
  id: '11111111-1111-4111-8111-111111111111',
  googleSub: 'admin-sub',
  email: 'm@example.com',
  name: 'محمد',
  state: 'active',
  paidUntil: '2027-01-01',
  isAdmin: true,
  sessionVersion: 1,
  telegramChatId: null,
};

const pending: Account = {
  ...admin,
  id: '33333333-3333-4333-8333-333333333333',
  googleSub: 'customer-sub',
  email: 'c@example.com',
  name: 'عميل',
  state: 'pendingApproval',
  paidUntil: null,
  isAdmin: false,
};

function stores(account: Account) {
  const activated: string[] = [];
  const rejected: string[] = [];
  const codes: CodeStore = {
    async issue() {
      return { code: '123456', expiresAt: '2026-12-12T09:00:00Z' };
    },
    async claim() {
      return 'ok';
    },
    async activate(id) {
      activated.push(id);
    },
  };
  return {
    activated,
    rejected,
    deps: {
      store: {
        async findByGoogleSub() {
          return account;
        },
        async getById(id: string) {
          if (id === account.id) return account;
          if (id === admin.id) return admin;
          if (id === pending.id) return pending;
          return null;
        },
        async createFromGoogle() {
          throw new Error('not used');
        },
        async recordSession() {},
        async bumpSessionVersion() {
          return 2;
        },
      },
      codes,
      admin: {
        async reject(id: string) {
          rejected.push(id);
        },
      },
    },
  };
}

async function request(
  path: string,
  body?: unknown,
  subject: string = admin.id,
): Promise<Request> {
  const { token } = await signSession(
    { sub: subject, sid: '22222222-2222-4222-8222-222222222222', sv: 1 },
    baseEnv.SESSION_SECRET,
  );
  return new Request(`https://api.example.com${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe('the code itself', () => {
  it('is six digits', () => {
    for (let i = 0; i < 50; i += 1) {
      expect(randomCode()).toMatch(/^\d{6}$/);
    }
  });

  it('hashes with the account id, so the same code differs per account', async () => {
    const a = await hashCode('account-a', '123456');
    const b = await hashCode('account-b', '123456');
    expect(a).not.toBe(b);
    expect(a).toHaveLength(64);
    expect(await hashCode('account-a', '123456')).toBe(a);
  });

  it('refuses anything that is not six digits', () => {
    expect(() => assertCodeShape('12345')).toThrowError(/الكود/);
    expect(() => assertCodeShape('abcdef')).toThrowError(/الكود/);
    expect(assertCodeShape(' 123456 ')).toBe('123456');
  });
});

describe('claiming the code', () => {
  it('activates the pending account', async () => {
    const world = stores(pending);
    const res = await postCode(
      await request('/v1/auth/code', { code: '123456' }, pending.id),
      envOff,
      world.deps,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, state: 'active' });
    expect(world.activated).toEqual([pending.id]);
  });

  it('says why a claim failed, with the right status', async () => {
    for (const [result, status, code] of [
      ['invalid', 400, 'code_invalid'],
      ['expired', 409, 'code_expired'],
      ['used', 409, 'code_used'],
      ['too_many', 429, 'code_attempts'],
    ] as Array<[ClaimResult, number, string]>) {
      const world = stores(pending);
      world.deps.codes.claim = async () => result;
      await expect(
        postCode(
          await request('/v1/auth/code', { code: '123456' }, pending.id),
          envOff,
          world.deps,
        ),
      ).rejects.toMatchObject({ status, code });
    }
  });

  it('refuses an account that is not pending', async () => {
    const world = stores(admin);
    await expect(
      postCode(await request('/v1/auth/code', { code: '123456' }, admin.id), envOff, world.deps),
    ).rejects.toMatchObject({ status: 409, code: 'account_not_pending' });
  });
});

describe('approving and rejecting', () => {
  it('refuses to approve while multi-account is off', async () => {
    const world = stores(admin);
    await expect(
      approveRequest(await request(`/v1/admin/requests/${pending.id}/approve`), envOff, pending.id, world.deps),
    ).rejects.toMatchObject({ status: 403, code: 'multi_account_disabled' });
  });

  it('issues a code when multi-account is on', async () => {
    const world = stores(admin);
    const res = await approveRequest(
      await request(`/v1/admin/requests/${pending.id}/approve`),
      envOn,
      pending.id,
      world.deps,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, code: '123456' });
  });

  it('is for the admin only', async () => {
    const world = stores(pending);
    await expect(
      approveRequest(
        await request(`/v1/admin/requests/${pending.id}/approve`, undefined, pending.id),
        envOn,
        pending.id,
        world.deps,
      ),
    ).rejects.toMatchObject({ status: 403, code: 'not_admin' });
  });

  it('rejects a signup by blocking it', async () => {
    const world = stores(admin);
    const res = await rejectRequest(
      await request(`/v1/admin/requests/${pending.id}/reject`),
      envOn,
      pending.id,
      world.deps,
    );
    expect(res.status).toBe(200);
    expect(world.rejected).toEqual([pending.id]);
  });

  it('refuses an account that does not exist', async () => {
    const world = stores(admin);
    await expect(
      rejectRequest(
        await request('/v1/admin/requests/99999999-9999-4999-8999-999999999999/reject'),
        envOn,
        '99999999-9999-4999-8999-999999999999',
        world.deps,
      ),
    ).rejects.toMatchObject({ status: 404, code: 'account_not_found' });
  });
});
