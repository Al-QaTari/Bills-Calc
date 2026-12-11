import { describe, expect, it } from 'vitest';
import {
  buildWallet,
  expectedNet,
  isOpen,
  netAtMaturity,
  walletEntries,
} from '../src/wallet';
import type { WalletBill } from '../src/wallet';
import { buildSnapshot } from '../src/snapshot';
import type { SnapshotInput } from '../src/snapshot';

const bill = (overrides: Partial<WalletBill> = {}): WalletBill => ({
  id: 'b1',
  faceValue: 500000,
  tenorDays: 91,
  issueDate: '2026-11-09',
  maturityDate: '2027-02-08',
  grossReturn: 29479.47,
  taxAmount: 5895.89,
  netReturn: 23583.58,
  purchasePrice: 470520.53,
  purchaseFee: 12.5,
  redemptionFee: 500,
  custodyFee: 24.93,
  soldOn: null,
  saleNet: null,
  actualCreditDate: null,
  actualTaxDebit: null,
  ...overrides,
});

describe('the wallet', () => {
  it('counts a bill with no settlement as open', () => {
    expect(isOpen(bill())).toBe(true);
    expect(isOpen(bill({ actualCreditDate: '2027-02-08', actualTaxDebit: 5895.89 }))).toBe(false);
    expect(isOpen(bill({ soldOn: '2026-12-01', saleNet: 476000 }))).toBe(false);
  });

  it('expected net is the gross return minus tax minus the known fees', () => {
    expect(expectedNet(bill())).toBe(23046.15);
  });

  it('a sold bill earns its proceeds minus the fees that applied, not the redemption fee', () => {
    const sold = bill({ soldOn: '2026-12-01', saleNet: 476000 });
    expect(expectedNet(sold)).toBe(475962.57);
  });

  it('what lands at maturity is the face value minus tax and fees', () => {
    expect(netAtMaturity(bill())).toBe(493566.68);
  });

  it('summarises the open bills only', () => {
    const wallet = buildWallet(
      [
        bill(),
        bill({
          id: 'b2',
          faceValue: 250000,
          tenorDays: 182,
          issueDate: '2026-11-12',
          maturityDate: '2027-05-13',
          grossReturn: 20000,
          taxAmount: 4000,
          netReturn: 16000,
          purchasePrice: 230000,
          purchaseFee: 6.25,
          redemptionFee: 250,
          custodyFee: 24.66,
        }),
        bill({
          id: 'b3',
          faceValue: 100000,
          actualCreditDate: '2026-12-01',
          actualTaxDebit: 1000,
        }),
      ],
      '2026-12-11',
      '2026-12-11T07:00:00Z',
    );
    expect(wallet.summary.nominal).toBe(750000);
    expect(wallet.summary.expectedNetProfit).toBe(38765.24);
  });

  it('picks the nearest maturity that has not passed', () => {
    const wallet = buildWallet(
      [
        bill({ id: 'later', maturityDate: '2027-05-13' }),
        bill({ id: 'nearest', maturityDate: '2026-12-21', tenorDays: 182 }),
      ],
      '2026-12-11',
      '2026-12-11T07:00:00Z',
    );
    expect(wallet.upcoming.date).toBe('2026-12-21');
    expect(wallet.upcoming.tenor).toBe(182);
    expect(wallet.upcoming.daysLeft).toBe(10);
  });

  it('an empty wallet is zeros, not a crash', () => {
    const wallet = buildWallet([], '2026-12-11', '2026-12-11T07:00:00Z');
    expect(wallet.summary).toEqual({ nominal: 0, expectedNetProfit: 0 });
    expect(wallet.upcoming.tenor).toBe(0);
    expect(wallet.entries).toEqual([]);
  });

  it('lists the movements newest first, the credit before the same day\'s debits', () => {
    const entries = walletEntries([bill()]);
    expect(entries.map((entry) => entry.title)).toEqual([
      'استحقاق إذن 91 يومًا',
      'خصم الضريبة',
      'خصم مصاريف أوراق مالية',
      'شراء إذن 91 يومًا',
    ]);
    expect(entries[0]?.amount).toBe(500000);
    expect(entries[0]?.isCredit).toBe(true);
    expect(entries[1]?.amount).toBe(-5895.89);
    expect(entries[3]?.amount).toBe(-470520.53);
    expect(entries[3]?.subtitle).toBe('09/11/2026 · 500,000 اسمي');
  });

  it('says the tenor in Arabic the way the app does', () => {
    expect(walletEntries([bill({ tenorDays: 1 })])[3]?.title).toBe('شراء إذن يوم واحد');
    expect(walletEntries([bill({ tenorDays: 7 })])[3]?.title).toBe('شراء إذن 7 أيام');
    expect(walletEntries([bill({ tenorDays: 364 })])[3]?.title).toBe('شراء إذن 364 يومًا');
  });

  it('a sold bill shows the sale instead of a maturity', () => {
    const entries = walletEntries([bill({ soldOn: '2026-12-01', saleNet: 476000 })]);
    expect(entries.map((entry) => entry.title)).toEqual([
      'بيع إذن 91 يومًا',
      'شراء إذن 91 يومًا',
    ]);
  });
});

const snapshotInput = (overrides: Partial<SnapshotInput> = {}): SnapshotInput => ({
  account: {
    name: 'محمد القطري',
    email: 'm@example.com',
    isAdmin: true,
    paidUntil: '2027-01-01',
    state: 'active',
  },
  marketRows: [
    { tenor: 91, sessionDate: '06/12/2026', yield: 25.13 },
    { tenor: 182, sessionDate: '10/12/2026', yield: 25.719 },
  ],
  bills: [bill()],
  notifications: [
    {
      category: 'security',
      title: 'دخول جديد من جهاز مختلف',
      subtitle: '…',
      tone: 'unread',
    },
    { category: 'market', title: 'عائد جديد', subtitle: '…', tone: 'read' },
  ],
  notificationMeta: {
    telegramStatus: 'متوقف',
    lastLogin: '9:12 مساءً',
    devicesCount: 2,
    phoneAlertsEnabled: false,
  },
  admin: {
    pendingRequests: [],
    code: null,
    clients: [{ name: 'محمد القطري', detail: 'أنت', status: 'active', isMe: true }],
  },
  todayIso: '2026-12-11',
  dataUpdatedAt: '2026-12-10T00:00:00Z',
  dataSource: 'live',
  ...overrides,
});

describe('the snapshot', () => {
  it('carries the market, the table, the chart, the wallet and the admin block', () => {
    const body = buildSnapshot(snapshotInput());
    expect(body.market.quotes.map((quote) => quote.tenor)).toEqual([91, 182]);
    expect(body.market.nextAuction.date).toBe('2026-12-13');
    expect(body.auctionRows.length).toBe(2);
    expect(body.yieldSeries.length).toBe(2);
    expect(body.wallet.summary.nominal).toBe(500000);
    expect(body.notifications.unreadCount).toBe(1);
    expect(body.admin?.clients.length).toBe(1);
    expect(body.writesEnabled).toBe(true);
    expect(body.dataSource).toBe('live');
  });

  it('gives everyone else a null admin block, whatever the store returned', () => {
    const body = buildSnapshot(
      snapshotInput({
        account: { ...snapshotInput().account, isAdmin: false },
      }),
    );
    expect(body.admin).toBeNull();
  });

  it('a cached snapshot cannot be written to', () => {
    const body = buildSnapshot(snapshotInput({ dataSource: 'snapshot' }));
    expect(body.writesEnabled).toBe(false);
  });

  it('a pending account cannot be written to either', () => {
    const body = buildSnapshot(
      snapshotInput({
        account: { ...snapshotInput().account, state: 'pendingApproval' },
      }),
    );
    expect(body.writesEnabled).toBe(false);
  });
});
