import { describe, expect, it } from 'vitest';
import { signSession } from '../src/session';
import {
  LedgerInputError,
  addDays,
  estimateCustodyFee,
  estimatePurchaseFee,
  estimateRedemptionFee,
  previewBill,
  round2,
} from '../src/ledger';
import { postPreview } from '../src/handlers/ledger';
import type { Account, AccountStore } from '../src/accounts';
import type { Env } from '../src/env';

const env = {
  GOOGLE_CLIENT_ID: 'test-client-id',
  MULTI_ACCOUNT_ENABLED: '0',
  ALLOWED_ORIGINS: 'https://al-qatari.github.io',
  SESSION_SECRET: 'test-secret-not-the-real-one-0123456789',
  ADMIN_GOOGLE_SUB: 'admin-sub',
} as unknown as Env;

const activeAccount: Account = {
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

function fakeStore(account: Account | null): AccountStore {
  return {
    async findByGoogleSub() {
      return account;
    },
    async getById() {
      return account;
    },
    async createFromGoogle() {
      throw new Error('not used');
    },
    async recordSession() {},
    async bumpSessionVersion() {
      return 2;
    },
  };
}

async function authorizedRequest(body: unknown): Promise<Request> {
  const { token } = await signSession(
    { sub: activeAccount.id, sid: '22222222-2222-4222-8222-222222222222', sv: 1 },
    env.SESSION_SECRET,
  );
  return new Request('https://api.example.com/v1/ledger/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

describe('the money', () => {
  it('matches the Python calculator and the app for the approved bill', () => {
    const result = previewBill({
      faceValue: 500000,
      yieldRate: 25.13,
      tenorDays: 91,
      issueDate: '2026-12-10',
    });
    expect(result.purchasePrice).toBe(470520.53);
    expect(result.grossReturn).toBe(29479.47);
    expect(result.taxAmount).toBe(5895.89);
    expect(result.netReturn).toBe(23583.58);
    expect(result.totalPayout).toBe(500000);
    expect(result.maturityDate).toBe('2027-03-11');
    expect(result.profitRatio).toBe(5.01);
  });

  it('price plus gross return is the face value, to the piastre', () => {
    const result = previewBill({
      faceValue: 750000,
      yieldRate: 26.436,
      tenorDays: 364,
      issueDate: '2026-12-10',
    });
    expect(round2(result.purchasePrice + result.grossReturn)).toBe(750000);
    expect(round2(result.grossReturn - result.taxAmount)).toBe(result.netReturn);
  });

  it('charges the custodian fees the desktop app charges', () => {
    expect(estimatePurchaseFee(500000)).toBe(12.5);
    expect(estimatePurchaseFee(100000000)).toBe(1000); // capped
    expect(estimateRedemptionFee(500000)).toBe(500);
    expect(estimateRedemptionFee(2000000)).toBe(1000); // capped
    expect(estimateCustodyFee(500000, 91)).toBe(24.93);
  });

  it('reports the fees and the profit after them', () => {
    const result = previewBill({
      faceValue: 500000,
      yieldRate: 25.13,
      tenorDays: 91,
      issueDate: '2026-12-10',
    });
    expect(result.fees).toEqual({
      purchase: 12.5,
      redemption: 500,
      custody: 24.93,
      total: 537.43,
    });
    expect(result.netProfitAfterFees).toBe(23046.15);
  });

  it('a 0% tax rate keeps the whole gross return', () => {
    const result = previewBill({
      faceValue: 100000,
      yieldRate: 25,
      tenorDays: 364,
      taxRate: 0,
      issueDate: '2026-12-10',
    });
    expect(result.taxAmount).toBe(0);
    expect(result.netReturn).toBe(result.grossReturn);
  });

  it('adds the tenor to the issue date across a month and a year', () => {
    expect(addDays('2026-12-10', 91)).toBe('2027-03-11');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('refuses the inputs the Python calculator refuses', () => {
    const base = { faceValue: 500000, yieldRate: 25, tenorDays: 91, issueDate: '2026-12-10' };
    expect(() => previewBill({ ...base, faceValue: 0 })).toThrowError(LedgerInputError);
    expect(() => previewBill({ ...base, yieldRate: 0 })).toThrowError(/معدل العائد/);
    expect(() => previewBill({ ...base, tenorDays: 0 })).toThrowError(/أجل الإذن/);
    expect(() => previewBill({ ...base, taxRate: 120 })).toThrowError(/الضريبة/);
    expect(() => previewBill({ ...base, issueDate: '10/12/2026' })).toThrowError(/YYYY-MM-DD/);
  });
});

describe('POST /v1/ledger/preview', () => {
  it('answers with the computed bill for an active session', async () => {
    const request = await authorizedRequest({
      faceValue: 500000,
      yieldRate: 25.13,
      tenorDays: 91,
      issueDate: '2026-12-10',
      // A client that sends its own numbers for derived fields is ignored.
      purchasePrice: 1,
      netReturn: 999999,
    });
    const res = await postPreview(request, env, { store: fakeStore(activeAccount) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, number>;
    expect(body.purchasePrice).toBe(470520.53);
    expect(body.netReturn).toBe(23583.58);
  });

  it('rejects a bad field with the contract error shape', async () => {
    const request = await authorizedRequest({
      faceValue: 500000,
      yieldRate: 25.13,
      tenorDays: 0,
      issueDate: '2026-12-10',
    });
    await expect(postPreview(request, env, { store: fakeStore(activeAccount) })).rejects.toMatchObject(
      { status: 400, code: 'tenor_invalid' },
    );
  });

  it('refuses a pending account', async () => {
    const request = await authorizedRequest({
      faceValue: 500000,
      yieldRate: 25.13,
      tenorDays: 91,
      issueDate: '2026-12-10',
    });
    await expect(
      postPreview(request, env, { store: fakeStore({ ...activeAccount, state: 'pendingApproval' }) }),
    ).rejects.toMatchObject({ status: 403, code: 'account_pending' });
  });

  it('refuses a request without a session', async () => {
    const request = new Request('https://api.example.com/v1/ledger/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ faceValue: 1, yieldRate: 1, tenorDays: 1, issueDate: '2026-12-10' }),
    });
    await expect(postPreview(request, env, { store: fakeStore(activeAccount) })).rejects.toMatchObject({
      status: 401,
      code: 'session_missing',
    });
  });
});
