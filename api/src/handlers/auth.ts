import { ApiError } from '../errors';
import { json, readJson } from '../http';
import { db } from '../db';
import { accountSummary, mayCreateAccount, postgresAccounts } from '../accounts';
import type { Account, AccountStore } from '../accounts';
import { verifyGoogleIdToken } from '../google';
import { signSession, verifySession } from '../session';
import type { SessionClaims } from '../session';
import type { Env } from '../env';

export interface Session {
  claims: SessionClaims;
  account: Account;
  store: AccountStore;
}

/**
 * Lets a handler swap the account store (tests run without a database) and the
 * clock-dependent verification stays where it is.
 */
export interface SessionDeps {
  store?: AccountStore;
}

export async function requireSession(
  request: Request,
  env: Env,
  deps: SessionDeps = {},
): Promise<Session> {
  const header = request.headers.get('authorization') ?? '';
  const [scheme, token] = header.split(' ');
  if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) {
    throw new ApiError(401, 'session_missing', 'سجّل الدخول أولًا.');
  }
  const claims = await verifySession(token, env.SESSION_SECRET);
  const store = deps.store ?? postgresAccounts(db(env));
  const account = await store.getById(claims.sub);
  if (!account) throw new ApiError(401, 'session_invalid', 'الجلسة غير صالحة.');
  if (account.sessionVersion !== claims.sv) {
    throw new ApiError(401, 'session_revoked', 'تم إنهاء هذه الجلسة، سجّل الدخول من جديد.');
  }
  return { claims, account, store };
}

/** Data endpoints need an active, paid account. Pending or expired ones do not get here. */
export function requireActive(session: Session): Account {
  const { account } = session;
  if (account.state === 'blocked') throw new ApiError(403, 'account_blocked', 'هذا الحساب موقوف نهائيًا.');
  if (account.state === 'suspended') throw new ApiError(403, 'account_suspended', 'هذا الحساب موقوف مؤقتًا.');
  if (account.state === 'pendingApproval') {
    throw new ApiError(403, 'account_pending', 'الحساب في انتظار الموافقة.');
  }
  if (account.state === 'expired') throw new ApiError(403, 'subscription_expired', 'انتهى الاشتراك.');
  return account;
}

export async function postGoogle(request: Request, env: Env): Promise<Response> {
  const body = await readJson<{ idToken?: string }>(request);
  if (!body.idToken) throw new ApiError(400, 'id_token_missing', 'رمز تسجيل الدخول مطلوب.');

  // Bind the store first: a deployment without a database should say so at once,
  // rather than after a round trip to Google.
  const store = postgresAccounts(db(env));
  const identity = await verifyGoogleIdToken(body.idToken, { clientId: env.GOOGLE_CLIENT_ID });

  let account = await store.findByGoogleSub(identity.sub);
  if (!account) {
    const decision = mayCreateAccount(env, identity);
    if (!decision.allowed) {
      throw new ApiError(
        403,
        'account_not_provisioned',
        'هذا الحساب غير مسجّل في التطبيق. اطلب من الإدارة إضافته.',
      );
    }
    account = await store.createFromGoogle(identity, { isAdmin: decision.isAdmin });
  }

  if (account.state === 'blocked') {
    throw new ApiError(403, 'account_blocked', 'هذا الحساب موقوف نهائيًا.');
  }

  const sessionId = crypto.randomUUID();
  const { token, expiresAt } = await signSession(
    { sub: account.id, sid: sessionId, sv: account.sessionVersion },
    env.SESSION_SECRET,
  );
  await store.recordSession(account.id, sessionId, request.headers.get('user-agent'));

  return json({ sessionToken: token, expiresAt, account: accountSummary(account) });
}

export async function getMe(request: Request, env: Env): Promise<Response> {
  const session = await requireSession(request, env);
  return json({
    account: accountSummary(session.account),
    permissions: { canWriteLedger: session.account.state === 'active' },
  });
}

export async function postLogout(request: Request, env: Env): Promise<Response> {
  const session = await requireSession(request, env);
  let body: { allDevices?: boolean } = {};
  if ((request.headers.get('content-length') ?? '0') !== '0') {
    body = await readJson<{ allDevices?: boolean }>(request).catch(() => ({}));
  }
  if (body.allDevices === true) {
    const sessionVersion = await session.store.bumpSessionVersion(session.account.id);
    return json({ ok: true, sessionVersion });
  }
  return json({ ok: true });
}

/**
 * Build-time probe, only when DEBUG_VERIFY=1: proves Google verification works
 * end to end before any table exists. Returns claims, never a session.
 */
export async function postVerify(request: Request, env: Env): Promise<Response> {
  if (env.DEBUG_VERIFY !== '1') throw new ApiError(404, 'not_found', 'غير موجود.');
  const body = await readJson<{ idToken?: string }>(request);
  if (!body.idToken) throw new ApiError(400, 'id_token_missing', 'رمز تسجيل الدخول مطلوب.');
  const identity = await verifyGoogleIdToken(body.idToken, { clientId: env.GOOGLE_CLIENT_ID });
  return json({
    verified: true,
    sub: identity.sub,
    email: identity.email,
    name: identity.name,
    wouldBeAdmin: (env.ADMIN_GOOGLE_SUB ?? '') === identity.sub,
    multiAccountEnabled: env.MULTI_ACCOUNT_ENABLED === '1',
  });
}
