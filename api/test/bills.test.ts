import { describe, expect, it } from 'vitest';
import { signSession } from '../src/session';
import { confirmBill, deleteBill, patchBill, postBill } from '../src/handlers/bills';
import type { BillInput, BillStore, StoredBill } from '../src/bills';
import { newBillRow } from '../src/bills';
import type { Account } from '../src/accounts';
import type { SnapshotStore } from '../src/stores';
import type { Env } from '../src/env';

const env = {
  GOOGLE_CLIENT_ID: 'test-client-id',
  MULTI_ACCOUNT_ENABLED: '0',
  ALLOWED_ORIGINS: 'https://al-qatari.github.io',
  SESSION_SECRET: 'test-secret-not-the-real-one-0123456789',
  ADMIN_GOOGLE_SUB: 'admin-sub',
} as unknown as Env;

const account: Account = {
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

const accountStore = {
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

const snapshotStore: SnapshotStore = {
  async load() {
    return {
      marketRows: [],
      latestScrapeAt: '2026-12-11T00:00:00Z',
      bills: [],
      notifications: [],
      notificationMeta: {
        telegramStatus: 'متوقف',
        lastLogin: '',
        devicesCount: 0,
        phoneAlertsEnabled: false,
      },
      admin: null,
    };
  },
};

/** In-memory stand-in for the Postgres store. */
function fakeBills(): BillStore & { rows: Map<number, StoredBill> } {
  const rows = new Map<number, StoredBill>();
  let nextId = 1;
  const asStored = (
    values: BillInput & Record<string, unknown>,
    id: number,
    version: number,
  ): StoredBill => {
    const preview = newBillRow(values).preview;
    return {
      id,
      version,
      note: values.note ?? '',
      issueDate: values.issueDate,
      faceValue: values.faceValue,
      yieldRate: values.yieldRate,
      tenorDays: values.tenorDays,
      taxRate: values.taxRate ?? 20,
      ...preview,
      confirmedFields: [],
    };
  };
  return {
    rows,
    async insert(values) {
      const id = nextId++;
      const stored = asStored(values as unknown as BillInput & Record<string, unknown>, id, 1);
      rows.set(id, stored);
      return stored;
    },
    async get(id) {
      return rows.get(id) ?? null;
    },
    async update(id, version, changes) {
      const current = rows.get(id);
      if (!current || current.version !== version) return null;
      const updated: StoredBill = {
        ...current,
        note: changes.note ?? current.note,
        issueDate: changes.issueDate ?? current.issueDate,
        version: current.version + 1,
      };
      rows.set(id, updated);
      return updated;
    },
    async remove(id, version) {
      const current = rows.get(id);
      if (!current || current.version !== version) return false;
      rows.delete(id);
      return true;
    },
    async confirm(id, field, value) {
      const current = rows.get(id);
      if (!current) return null;
      const updated: StoredBill = {
        ...current,
        version: current.version + 1,
        confirmedFields: [...new Set([...current.confirmedFields, field])],
      };
      void value;
      rows.set(id, updated);
      return updated;
    },
    async count() {
      return rows.size;
    },
  };
}

async function request(path: string, method: string, body?: unknown): Promise<Request> {
  const { token } = await signSession(
    { sub: account.id, sid: '22222222-2222-4222-8222-222222222222', sv: 1 },
    env.SESSION_SECRET,
  );
  return new Request(`https://api.example.com${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const validBill = {
  faceValue: 500000,
  yieldRate: 25.13,
  tenorDays: 91,
  issueDate: '2026-12-10',
  note: 'أول إذن',
};

function deps(bills = fakeBills()) {
  return { store: accountStore, snapshotStore, bills };
}

describe('saving a bill', () => {
  it('stores the server-computed money and answers with a fresh snapshot', async () => {
    const bills = fakeBills();
    const res = await postBill(
      await request('/v1/ledger/bills', 'POST', {
        ...validBill,
        // A client that sends its own figures is ignored.
        purchasePrice: 1,
        netReturn: 999999,
      }),
      env,
      deps(bills),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { bill: StoredBill; snapshot: unknown };
    expect(body.bill.purchasePrice).toBe(470520.53);
    expect(body.bill.maturityDate).toBe('2027-03-11');
    expect(body.bill.version).toBe(1);
    expect(body.snapshot).toBeTruthy();
    expect(bills.rows.size).toBe(1);
  });

  it('refuses a note longer than 500 characters', async () => {
    await expect(
      postBill(
        await request('/v1/ledger/bills', 'POST', { ...validBill, note: 'x'.repeat(501) }),
        env,
        deps(),
      ),
    ).rejects.toMatchObject({ status: 400, code: 'note_too_long' });
  });

  it('refuses nonsense numbers with the ledger code', async () => {
    await expect(
      postBill(
        await request('/v1/ledger/bills', 'POST', { ...validBill, tenorDays: 0 }),
        env,
        deps(),
      ),
    ).rejects.toMatchObject({ status: 400, code: 'tenor_invalid' });
  });

  it('refuses a pending account', async () => {
    const pending = { ...accountStore, async getById() { return { ...account, state: 'pendingApproval' as const }; } };
    await expect(
      postBill(await request('/v1/ledger/bills', 'POST', validBill), env, {
        store: pending,
        snapshotStore,
        bills: fakeBills(),
      }),
    ).rejects.toMatchObject({ status: 403, code: 'account_pending' });
  });
});

describe('editing and deleting', () => {
  it('edits with the version it last saw and bumps it', async () => {
    const bills = fakeBills();
    const created = await (
      await postBill(await request('/v1/ledger/bills', 'POST', validBill), env, deps(bills))
    ).json() as { bill: StoredBill };

    const res = await patchBill(
      await request(`/v1/ledger/bills/${created.bill.id}`, 'PATCH', {
        version: 1,
        note: 'ملاحظة جديدة',
      }),
      env,
      String(created.bill.id),
      deps(bills),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { bill: StoredBill };
    expect(body.bill.note).toBe('ملاحظة جديدة');
    expect(body.bill.version).toBe(2);
  });

  it('a stale version is a 409, not a silent overwrite', async () => {
    const bills = fakeBills();
    const created = await (
      await postBill(await request('/v1/ledger/bills', 'POST', validBill), env, deps(bills))
    ).json() as { bill: StoredBill };

    await expect(
      patchBill(
        await request(`/v1/ledger/bills/${created.bill.id}`, 'PATCH', { version: 7, note: 'x' }),
        env,
        String(created.bill.id),
        deps(bills),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'stale_version' });
  });

  it('deletes with the version, and refuses a stale one', async () => {
    const bills = fakeBills();
    const created = await (
      await postBill(await request('/v1/ledger/bills', 'POST', validBill), env, deps(bills))
    ).json() as { bill: StoredBill };

    await expect(
      deleteBill(
        await request(`/v1/ledger/bills/${created.bill.id}?version=9`, 'DELETE'),
        env,
        String(created.bill.id),
        deps(bills),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'stale_version' });

    const res = await deleteBill(
      await request(`/v1/ledger/bills/${created.bill.id}?version=1`, 'DELETE'),
      env,
      String(created.bill.id),
      deps(bills),
    );
    expect(res.status).toBe(200);
    expect(bills.rows.size).toBe(0);
  });

  it('needs a version at all', async () => {
    await expect(
      patchBill(
        await request('/v1/ledger/bills/1', 'PATCH', { note: 'x' }),
        env,
        '1',
        deps(),
      ),
    ).rejects.toMatchObject({ status: 400, code: 'version_required' });
  });
});

describe('confirming a statement field', () => {
  it('records the field the customer confirmed', async () => {
    const bills = fakeBills();
    const created = await (
      await postBill(await request('/v1/ledger/bills', 'POST', validBill), env, deps(bills))
    ).json() as { bill: StoredBill };

    const res = await confirmBill(
      await request(`/v1/ledger/bills/${created.bill.id}/confirm`, 'POST', {
        field: 'tax',
        value: 5895.89,
      }),
      env,
      String(created.bill.id),
      deps(bills),
    );
    const body = (await res.json()) as { bill: StoredBill };
    expect(body.bill.confirmedFields).toContain('actual_tax_debit');
  });

  it('refuses a field name it does not own', async () => {
    await expect(
      confirmBill(
        await request('/v1/ledger/bills/1/confirm', 'POST', { field: 'drop table', value: 1 }),
        env,
        '1',
        deps(),
      ),
    ).rejects.toMatchObject({ status: 400, code: 'confirm_field_unknown' });
  });

  it('refuses a missing value', async () => {
    await expect(
      confirmBill(
        await request('/v1/ledger/bills/1/confirm', 'POST', { field: 'tax' }),
        env,
        '1',
        deps(),
      ),
    ).rejects.toMatchObject({ status: 400, code: 'value_required' });
  });
});
