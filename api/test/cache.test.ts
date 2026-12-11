import { describe, expect, it } from 'vitest';
import { PRIVATE_CACHE, applyCachePolicy } from '../src/cache';
import { etagFor } from '../src/handlers/snapshot';

const walletPayload = {
  account: { name: 'محمد', email: 'm@example.com' },
  wallet: { summary: { nominal: 750000, expectedNetProfit: 23046.15 }, entries: [] },
  admin: { clients: [{ accountId: 'x', nominal: 1200000 }] },
};

function varyOf(response: Response): string[] {
  return (response.headers.get('vary') ?? '')
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

describe('every response forbids shared caching', () => {
  it('marks a body carrying wallet and admin data private and unstorable', async () => {
    const original = Response.json(walletPayload);
    const response = applyCachePolicy(original);

    expect(response.headers.get('cache-control')).toBe(PRIVATE_CACHE);
    expect(response.headers.get('cache-control')).toContain('private');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('pragma')).toBe('no-cache');
    expect(varyOf(response)).toEqual(expect.arrayContaining(['origin', 'authorization']));

    // The body survives the rewrite.
    expect(await response.json()).toEqual(walletPayload);
  });

  it('keeps the policy on a 304, which a cache could otherwise store as public', () => {
    const notModified = new Response(null, { status: 304, headers: { ETag: 'W/"abc"' } });
    const response = applyCachePolicy(notModified);

    expect(response.status).toBe(304);
    expect(response.headers.get('cache-control')).toBe(PRIVATE_CACHE);
    expect(varyOf(response)).toEqual(expect.arrayContaining(['origin', 'authorization']));
    expect(response.body).toBeNull();
  });

  it('keeps the policy on an error, which can still echo request context', async () => {
    const response = applyCachePolicy(
      Response.json({ error: { code: 'account_not_provisioned' }, sub: '123' }, { status: 403 }),
    );
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe(PRIVATE_CACHE);
    expect(await response.json()).toMatchObject({ sub: '123' });
  });

  it('does not duplicate a Vary the CORS layer already set', () => {
    const withCorsVary = new Response('{}', { headers: { Vary: 'Origin' } });
    const response = applyCachePolicy(withCorsVary);
    const vary = varyOf(response);
    expect(vary.filter((part) => part === 'origin')).toHaveLength(1);
    expect(vary).toContain('authorization');
  });

  it('applies the same policy to a preflight', () => {
    const response = applyCachePolicy(new Response(null, { status: 204, headers: { Vary: 'Origin' } }));
    expect(response.status).toBe(204);
    expect(response.headers.get('cache-control')).toBe(PRIVATE_CACHE);
  });
});

describe('the validator is scoped to the account', () => {
  it('gives two accounts different validators for an identical body', async () => {
    const a = await etagFor('account-a', walletPayload);
    const b = await etagFor('account-b', walletPayload);
    expect(a).not.toBe(b);
  });

  it('gives the same account the same validator for the same body', async () => {
    expect(await etagFor('account-a', walletPayload)).toBe(await etagFor('account-a', walletPayload));
  });

  it('changes the validator when the body changes', async () => {
    const before = await etagFor('account-a', walletPayload);
    const after = await etagFor('account-a', { ...walletPayload, wallet: { summary: { nominal: 1, expectedNetProfit: 0 } } });
    expect(after).not.toBe(before);
  });
});
