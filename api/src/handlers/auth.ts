import { logWorkerError } from '../logging';
import { ApiError } from '../errors';
import { json, readJson, readJsonOptional } from '../http';
import { withAccount } from '../db';
import { snapshotAfter } from './snapshot';
import { accountSummary, isReadOnly, mayCreateAccount, postgresAccounts } from '../accounts';
import type { Account, AccountStore } from '../accounts';
import { verifyGoogleIdToken } from '../google';
import { accountSubject, checkThrottle, clearThrottle, ipSubject, recordFailure } from '../throttle';
import { enforceApiLimit } from '../api-throttle';
import { sessionKeys, signSession, verifySession } from '../session';
import { assertCodeShape, claimCode, requireCodeSecret, type CodeRow } from '../codes';
import type { SessionClaims } from '../session';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';

export interface Session {
  claims: SessionClaims;
  account: Account;
  store: AccountStore;
}

export async function requireSession(request: Request, env: Env, ctx: RequestContext): Promise<Session> {
  const header = request.headers.get('authorization') ?? '';
  const [scheme, token] = header.split(' ');
  if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) {
    throw new ApiError(401, 'session_missing', 'سجّل الدخول أولًا.');
  }
  const claims = await verifySession(token, sessionKeys(env));
  const store = postgresAccounts(ctx.db());
  const account = await store.getById(claims.sub);
  if (!account) throw new ApiError(401, 'session_invalid', 'الجلسة غير صالحة.');
  if (account.sessionVersion !== claims.sv) {
    throw new ApiError(401, 'session_revoked', 'تم إنهاء هذه الجلسة، سجّل الدخول من جديد.');
  }
  // The session row itself: a token whose session was revoked (sign-out on that
  // device) must stop working at once, not at its expiry seven days later.
  if (claims.sid && !(await store.isSessionLive(account.id, claims.sid))) {
    throw new ApiError(401, 'session_revoked', 'تم إنهاء هذه الجلسة، سجّل الدخول من جديد.');
  }
  // أ٠٤ on the rest of the API: one counter per account, checked after the
  // session is proved real (a revoked token does not spend anyone's window) and
  // before the handler reads a single row. Over the limit, the answer is a 429
  // with Retry-After and nothing else happens.
  await enforceApiLimit(ctx.db(), account.id);
  return { claims, account, store };
}

/** Admin actions are his alone, checked before anything else happens. */
export function requireAdmin(session: Session): void {
  if (!session.account.isAdmin) {
    throw new ApiError(403, 'not_admin', 'هذا الإجراء للمدير فقط.');
  }
}

/**
 * Reading is allowed to an active account and to a read-only one.
 *
 * Read-only is the lapsed subscription after its grace month (023): the customer
 * keeps everything they own and loses only the ability to change it. Pending,
 * suspended and blocked accounts read nothing, as before.
 */
export function requireReadable(session: Session): Account {
  const { account } = session;
  if (account.state === 'blocked') throw new ApiError(403, 'account_blocked', 'هذا الحساب موقوف نهائيًا.');
  if (account.state === 'suspended') throw new ApiError(403, 'account_suspended', 'هذا الحساب موقوف مؤقتًا.');
  if (account.state === 'pendingApproval') {
    throw new ApiError(403, 'account_pending', 'الحساب في انتظار الموافقة.');
  }
  return account;
}

/**
 * Writing the ledger needs an active, paid account.
 *
 * Everything that changes the customer's bills goes through here. A read-only
 * account is refused with its own code, so the app can say "renew to add a bill"
 * instead of showing a lock screen for data it is still allowed to see.
 */
export function requireWritable(session: Session): Account {
  const account = requireReadable(session);
  if (isReadOnly(account)) {
    throw new ApiError(
      403,
      'account_read_only',
      'انتهى الاشتراك: التطبيق للقراءة فقط حتى التجديد. تقدر تشوف بياناتك وتصدّرها، لكن مش هتقدر تضيف أو تعدّل.',
    );
  }
  return account;
}

/**
 * Refusing an identity that has no account.
 *
 * While ADMIN_GOOGLE_SUB is unset the deployment is not configured yet, and the
 * only useful thing to say is "here is your own subject id, put it in the Worker
 * settings". That id belongs to the caller, comes from a token they just proved
 * they hold, and tells them nothing about anyone else. Once ADMIN_GOOGLE_SUB is
 * set, the refusal says nothing at all.
 */
export function provisioningError(env: Env, identity: { sub: string }): ApiError {
  const adminSub = (env.ADMIN_GOOGLE_SUB ?? '').trim();
  if (adminSub.length > 0) {
    return new ApiError(
      403,
      'account_not_provisioned',
      'هذا الحساب غير مسجّل في التطبيق. اطلب من الإدارة إضافته.',
    );
  }
  return new ApiError(
    403,
    'account_not_provisioned',
    'التطبيق لم يُضبط بعد. أضف ADMIN_GOOGLE_SUB في إعدادات الـ Worker بالقيمة التالية.',
    { sub: identity.sub },
  );
}

export async function postGoogle(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const body = await readJson<{ idToken?: string; consentAccepted?: unknown }>(request);
  // Type first: `!body.idToken` passes for an object, and the token split then
  // threw a 500 instead of a 400.
  if (typeof body.idToken !== 'string' || body.idToken.trim() === '') {
    throw new ApiError(400, 'id_token_missing', 'رمز تسجيل الدخول مطلوب.');
  }

  // Bind the store first: a deployment without a database should say so at once,
  // rather than after a round trip to Google.
  const store = postgresAccounts(ctx.db());

  // Before any crypto and before Google is called: is this caller allowed to
  // try at all? The row lives in the database, so it follows the address across
  // colos and isolates, and it grows with every failure.
  const subject = ipSubject(request);
  const state = await checkThrottle(ctx.db(), subject);
  if (state.blocked) {
    throw new ApiError(
      429,
      'rate_limited',
      'محاولات كثيرة من هذا الجهاز. حاول بعد قليل.',
      { retryAfter: state.retryAfterSeconds },
    );
  }

  let identity;
  try {
    identity = await verifyGoogleIdToken(body.idToken, { clientId: env.GOOGLE_CLIENT_ID });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      await recordFailure(ctx.db(), subject);
    }
    throw error;
  }
  await clearThrottle(ctx.db(), subject);

  let account = await store.findByGoogleSub(identity.sub);
  if (account?.state === 'blocked') {
    throw new ApiError(403, 'account_blocked', 'هذا الحساب موقوف نهائيًا.');
  }
  if (!account?.consentAt && body.consentAccepted !== true) {
    throw new ApiError(400, 'consent_required', 'وافق على إشعار الخصوصية قبل تسجيل الدخول.');
  }
  if (!account) {
    const decision = mayCreateAccount(env, identity);
    if (!decision.allowed) throw provisioningError(env, identity);
    account = await store.createFromGoogle(identity, { isAdmin: decision.isAdmin });
  } else if (!account.consentAt) {
    account.consentAt = await store.recordConsent(account.id);
  }

  const sessionId = crypto.randomUUID();
  const { token, expiresAt } = await signSession(
    { sub: account.id, sid: sessionId, sv: account.sessionVersion },
    sessionKeys(env),
  );
  await store.recordSession(account.id, sessionId, request.headers.get('user-agent'));

  return json({ sessionToken: token, expiresAt, account: accountSummary(account) });
}

export async function getMe(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  return json({
    account: accountSummary(session.account),
    permissions: { canWriteLedger: session.account.state === 'active' },
  });
}

export async function postLogout(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  // A Request that reached a Worker with a body carries no Content-Length, so
  // the body is read through the shared reader; an empty body is no options.
  const body = await readJsonOptional<{ allDevices?: boolean }>(request);
  if (body.allDevices === true) {
    const sessionVersion = await session.store.bumpSessionVersion(session.account.id);
    // Bumping the version voids every token, including the one on this device.
    // He asked to keep the session he is on, so the same call hands back a fresh
    // one at the new version: every other device is out, this one stays in.
    const sessionId = crypto.randomUUID();
    const { token, expiresAt } = await signSession(
      { sub: session.account.id, sid: sessionId, sv: sessionVersion },
      sessionKeys(env),
    );
    await session.store.recordSession(
      session.account.id,
      sessionId,
      request.headers.get('user-agent'),
    );
    return json({ ok: true, sessionVersion, sessionToken: token, expiresAt });
  }
  // Signing out on one device ends that device's session. It used to return ok
  // and touch nothing, so a copied token kept working for its full seven days.
  if (session.claims.sid) {
    await session.store.revokeSession(session.account.id, session.claims.sid);
  }
  return json({ ok: true });
}

interface RawCode {
  id: string;
  account_id: string;
  code_hash: string;
  issued_at: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
  attempts: number;
}

function toCodeRow(raw: RawCode): CodeRow {
  return {
    id: raw.id,
    accountId: raw.account_id,
    codeHash: raw.code_hash,
    issuedAt: raw.issued_at,
    expiresAt: raw.expires_at,
    usedAt: raw.used_at,
    revokedAt: raw.revoked_at,
    attempts: Number(raw.attempts),
  };
}

/**
 * POST /v1/auth/code: the customer types the code he issued.
 * Five wrong guesses burn the code; a used or expired one says so plainly.
 */
export async function postClaimCode(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  // A pending account waiting for its first code, and an expired one renewing:
  // both may claim a code. Only an account that is already active is refused.
  if (session.account.state !== 'pendingApproval' && session.account.state !== 'expired') {
    throw new ApiError(400, 'already_active', 'هذا الحساب مفعّل بالفعل.');
  }
  // أ٠٤: six attempts per ten minutes, keyed by the address and the account
  // together, checked before the code table is touched.
  const throttleSubject = accountSubject(request, session.account.id);
  const throttle = await checkThrottle(ctx.db(), throttleSubject);
  if (throttle.blocked) {
    throw new ApiError(429, 'rate_limited', 'محاولات كثيرة على هذا الحساب. حاول بعد قليل.', {
      retryAfter: throttle.retryAfterSeconds,
    });
  }

  const body = await readJson<{ code?: string }>(request);
  const submitted = assertCodeShape(body.code);

  // The code row whose attempt failed, recorded so the counter can be written
  // after the transaction rolls back. It used to be incremented inside the
  // transaction that the refusal then rolled back, so a six-digit code could be
  // guessed without limit.
  let failedCodeId: string | null = null;

  let result;
  try {
    result = await withAccount(ctx.db(), session.account.id, async (tx) => {
    const rows = await tx.unsafe<RawCode[]>(
      `select id::text as id, account_id::text as account_id, code_hash,
              issued_at::text as issued_at, expires_at::text as expires_at,
              used_at::text as used_at, revoked_at::text as revoked_at, attempts
         from access_codes
        where account_id = $1::uuid and used_at is null and revoked_at is null
        order by issued_at desc limit 1`,
      [session.account.id],
    );
    const row = rows[0] ? toCodeRow(rows[0]) : null;
    const claim = await claimCode(row, submitted, requireCodeSecret(env));

    if (!claim.ok) {
      if (row) failedCodeId = row.id;
      const status = claim.code === 'too_many_attempts' ? 429 : 400;
      throw new ApiError(status, claim.code, claim.message);
    }

    await tx.unsafe(`update access_codes set used_at = now() where id = $1::uuid`, [row!.id]);
    await tx.unsafe(
      `update accounts set state = 'active', last_login_at = now() where id = $1::uuid`,
      [session.account.id],
    );

    const fresh = await tx.unsafe<{ id: string }[]>(`select id::text as id from accounts where id = $1::uuid`, [
      session.account.id,
    ]);
    if (!fresh[0]) throw new ApiError(500, 'account_missing', 'تعذّر تفعيل الحساب.');
      const account = { ...session.account, state: 'active' as const };
      return { account, snapshot: await snapshotAfter(tx, account, session.claims.sid, env) };
    });
  } catch (error) {
    if (failedCodeId !== null) {
      // Outside the rolled-back transaction, on its own connection: the attempt
      // is recorded even though the request was refused.
      try {
        await ctx.db().unsafe(`update access_codes set attempts = attempts + 1 where id = $1::uuid`, [
          failedCodeId,
        ]);
        await recordFailure(ctx.db(), throttleSubject);
      } catch {
        logWorkerError('code_counter_failed');
      }
    }
    throw error;
  }

  return json({ account: accountSummary(result.account), snapshot: result.snapshot });
}
