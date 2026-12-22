import { logWorkerError } from '../logging';
import { ApiError } from '../errors';
import { json, readJson, readJsonOptional } from '../http';
import { withAccount } from '../db';
import { snapshotAfter } from './snapshot';
import { cacheBumpGeneration } from '../redis';
import { accountSummary, isReadOnly, mayCreateAccount, postgresAccounts } from '../accounts';
import { readOnlyModeOn } from '../read-only';
import type { Account, AccountStore } from '../accounts';
import { cairoToday } from '../market';
import { verifyGoogleIdToken } from '../google';
import { accountSubject, checkThrottle, clearThrottle, ipSubject, recordFailure } from '../throttle';
import { gateRefusal, readGate } from '../gate';
import { enforceApiLimit } from '../api-throttle';
import { deviceIdFrom, sessionKeys, signSession, verifySession } from '../session';
import { cookieMode, readSessionCookie, withClearedSessionCookie, withSessionCookie } from '../session-cookie';
import { assertCodeShape, bumpCodeAttempts, claimCode, requireCodeSecret, type CodeRow } from '../codes';
import type { SessionClaims } from '../session';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';

export interface Session {
  claims: SessionClaims;
  account: Account;
  store: AccountStore;
}

/**
 * The caller's session: the bearer token when the request carries one, otherwise the
 * session cookie.
 *
 * The two are not mixed. A request that sends an `Authorization` header is judged on
 * that header alone, even if a cookie came with it: a header is chosen by the client
 * on purpose, a cookie is attached by the browser without asking, and silently falling
 * back from a bad header to a good cookie would let a stale or hostile header ride a
 * real session. The Android APK, the scheduled workflows and every service caller keep
 * using the header; the web build uses the cookie; neither can affect the other.
 */
export async function requireSession(
  request: Request,
  env: Env,
  ctx: RequestContext,
  options: { allowWhenGateClosed?: boolean } = {},
): Promise<Session> {
  const header = request.headers.get('authorization') ?? '';
  let token: string;
  if (header.trim() !== '') {
    const [scheme, value] = header.split(' ');
    if (!scheme || scheme.toLowerCase() !== 'bearer' || !value) {
      throw new ApiError(401, 'session_missing', 'سجّل الدخول أولًا.');
    }
    token = value;
  } else {
    const cookie = readSessionCookie(request, cookieMode(env));
    if (cookie === null) throw new ApiError(401, 'session_missing', 'سجّل الدخول أولًا.');
    token = cookie;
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
  // The gate, after the session is proved real and before anything is read: a
  // customer whose surface was switched off is refused on the next request, not
  // at the end of their seven days. His own account is never gated, and sign-out
  // is exempt (postLogout asks for it), so a locked-out customer can still end
  // the session they hold.
  if (!account.isAdmin && !options.allowWhenGateClosed) {
    const gate = await readGate(ctx.db(), env);
    // Same rule as the admin routes (row 45): a gate that could not be read is an
    // outage and answers 503, not "the feature is switched off".
    const refusal = gateRefusal(gate);
    if (refusal !== null) throw refusal;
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
  // Being the admin is not the same as being allowed to act. A suspended or blocked
  // admin kept every admin route, because this check never looked at the state - so
  // suspending him, the one action meant to stop him, did not.
  if (session.account.state === 'suspended') {
    throw new ApiError(403, 'account_suspended', 'هذا الحساب موقوف مؤقتًا.');
  }
  if (session.account.state === 'blocked') {
    throw new ApiError(403, 'account_blocked', 'هذا الحساب موقوف نهائيًا.');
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
  const subject = ipSubject(request, env);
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
    // The gate is read here, not earlier: the admin's own sign-in must never
    // depend on it, and a sign-in that is refused costs no query beyond this one.
    const gate = await readGate(ctx.db(), env);
    const decision = mayCreateAccount(env, identity, gate.open);
    if (!decision.allowed) {
      // Row 45: an outage is not a refusal. Only a gate that was actually read as
      // closed is answered with the provisioning message.
      if (gate.source === 'unreadable') throw gateRefusal(gate)!;
      throw provisioningError(env, identity);
    }
    account = await store.createFromGoogle(identity, { isAdmin: decision.isAdmin });
  } else if (!account.isAdmin) {
    // An account that already exists is still refused while the surface is off.
    // Signing in and being refused on the very next call would be the same lock
    // with a worse sentence. Same 503/403 split as requireSession (row 45).
    const gate = await readGate(ctx.db(), env);
    const refusal = gateRefusal(gate);
    if (refusal !== null) throw refusal;
  }
  if (account && !account.consentAt) {
    account.consentAt = await store.recordConsent(account.id);
  }

  const sessionId = crypto.randomUUID();
  const { token, expiresAt } = await signSession(
    { sub: account.id, sid: sessionId, sv: account.sessionVersion },
    sessionKeys(env),
  );
  await store.recordSession(account.id, sessionId, request.headers.get('user-agent'), deviceIdFrom(request));

  // The token still comes back in the body, because the APK and the workflows have
  // no cookie jar. The web build reads it from the httpOnly cookie instead and never
  // sees this field; it is the same token either way.
  return withSessionCookie(
    json({ sessionToken: token, expiresAt, account: accountSummary(account) }),
    request,
    cookieMode(env),
    token,
  );
}

/**
 * What /v1/me is allowed to promise about writing.
 *
 * It used to answer `state === 'active'`, which is not the question the write
 * guard asks: requireWritable also refuses a lapsed subscription that is inside
 * nothing but its grace month (023), and index.ts refuses every write while the
 * read-only brake is on. So the app showed an open form to an account whose
 * writes were refused with 403 - row 8. The answer now comes from the same two
 * facts the guard reads, and nothing else.
 */
export function canWriteLedger(account: Account, env: Env): boolean {
  if (account.state === 'blocked' || account.state === 'suspended' || account.state === 'pendingApproval') {
    return false;
  }
  if (isReadOnly(account)) return false;
  return !readOnlyModeOn(env);
}

export async function getMe(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  return json({
    account: accountSummary(session.account),
    permissions: { canWriteLedger: canWriteLedger(session.account, env) },
  });
}

export async function postLogout(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  // Sign-out is never gated: a customer locked out by the switch must still be
  // able to end the session they are holding.
  const session = await requireSession(request, env, ctx, { allowWhenGateClosed: true });
  // A Request that reached a Worker with a body carries no Content-Length, so
  // the body is read through the shared reader; an empty body is no options.
  const body = await readJsonOptional<{ allDevices?: boolean; keepCurrent?: boolean }>(request);
  if (body.allDevices === true) {
    const sessionVersion = await session.store.bumpSessionVersion(session.account.id);
    // «الخروج من كل الأجهزة» ends everything, this device included: the bump has
    // already revoked every live row, so this path stops here and clears the
    // cookie. It used to revive this device's row and hand back a token the
    // sign-out screen then threw away, which left a live session nobody held - the
    // second row that showed up on one phone. `keepCurrent` defaults to true so the
    // older callers keep the behaviour they were written against.
    // Ending sessions changes the device list and the sign-in count the snapshot
    // carries, so the copy built before this call is retired here.
    await cacheBumpGeneration(env, session.account.id);
    if (body.keepCurrent === false) {
      return withClearedSessionCookie(
        json({ ok: true, sessionVersion }),
        request,
        cookieMode(env),
      );
    }
    // Bumping the version voids every token, including the one on this device.
    // He asked to keep the session he is on, so this call hands back a fresh token
    // at the new version - but on the session row this device already had, not on
    // a new one. It used to insert a row and return a token the app may drop, and
    // the row then sat in the device list for seven days with nobody holding it.
    const sessionId = session.claims.sid ?? crypto.randomUUID();
    const { token, expiresAt } = await signSession(
      { sub: session.account.id, sid: sessionId, sv: sessionVersion },
      sessionKeys(env),
    );
    await session.store.restampSession(
      session.account.id,
      sessionId,
      request.headers.get('user-agent'),
      deviceIdFrom(request),
    );
    // The same reasoning as login: the new token is in the body for the header
    // clients, and in the cookie for the browser. Without the cookie here the
    // customer would be signed out of the one device he asked to keep.
    return withSessionCookie(
      json({ ok: true, sessionVersion, sessionToken: token, expiresAt }),
      request,
      cookieMode(env),
      token,
    );
  }
  // Signing out on one device ends that device's session. It used to return ok
  // and touch nothing, so a copied token kept working for its full seven days.
  if (session.claims.sid) {
    await session.store.revokeSession(session.account.id, session.claims.sid);
    await cacheBumpGeneration(env, session.account.id);
  }
  // Clearing is harmless for a header client - it ignores Set-Cookie - and required
  // for a browser, or the cookie outlives the session it names.
  return withClearedSessionCookie(json({ ok: true }), request, cookieMode(env));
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
  grant_days: number | null;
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
    grantDays: raw.grant_days === null || raw.grant_days === undefined ? null : Number(raw.grant_days),
  };
}

/**
 * POST /v1/auth/code: the customer types the code he issued.
 * Five wrong guesses burn the code; a used or expired one says so plainly.
 */
export async function postClaimCode(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  // A pending account waiting for its first code, and a lapsed one renewing: both
  // may claim a code. Lapsed is readOnly (023), which is also what the old
  // 'expired' rows are read as - the check used to name 'expired' alone, so a
  // customer whose grace month had ended was told "already active" and could
  // never renew at all.
  if (session.account.state !== 'pendingApproval' && !isReadOnly(session.account)) {
    throw new ApiError(400, 'already_active', 'هذا الحساب مفعّل بالفعل.');
  }
  // أ٠٤: six attempts per ten minutes, keyed by the address and the account
  // together, checked before the code table is touched.
  const throttleSubject = accountSubject(request, session.account.id, env);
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
              used_at::text as used_at, revoked_at::text as revoked_at, attempts,
              grant_days
         from access_codes
        where account_id = $1::uuid and used_at is null and revoked_at is null
        order by issued_at desc limit 1`,
      [session.account.id],
    );
    const row = rows[0] ? toCodeRow(rows[0]) : null;
    const claim = await claimCode(row, submitted, requireCodeSecret(env));

    // A code issued before 030 carries no grant. Claiming it would have to invent
    // a length, and inventing one hands out time he did not grant; the admin
    // issues a fresh code instead. Checked before the row is marked used, so the
    // code is not burned by the attempt.
    if (claim.ok && row && row.grantDays === null) {
      throw new ApiError(
        409,
        'code_has_no_grant',
        'هذا الكود قديم ومش محدد له مدة تجديد. اطلب كودًا جديدًا بالمدة المطلوبة.',
      );
    }

    if (!claim.ok) {
      // Only a guess that was actually compared counts. A code that was already
      // used, revoked, expired or burned is refused without being tested, and
      // inflating the counter for those would burn a fresh code for nothing.
      if (row && claim.code === 'code_invalid') failedCodeId = row.id;
      const status = claim.code === 'too_many_attempts' ? 429 : 400;
      throw new ApiError(status, claim.code, claim.message);
    }

    // Two claims can both pass the read above; only one may take the row. The
    // guard is in the statement, so the loser sees zero rows here and the whole
    // transaction (the activation included) rolls back instead of claiming twice.
    const claimed = await tx.unsafe<{ id: string }[]>(
      `update access_codes set used_at = now()
        where id = $1::uuid and used_at is null
        returning id::text as id`,
      [row!.id],
    );
    if (claimed.length === 0) {
      throw new ApiError(400, 'code_used', 'تم استخدام هذا الكود من قبل.');
    }
    // 033 guards the account columns that decide access: a customer's transaction
    // may not set state or paid_until. Proving a code is the one exception, and it
    // is declared here for this transaction only, so the guard can tell a real
    // claim from a customer writing to his own row.
    await tx.unsafe(`select set_config('app.subscription_claim', 'on', true)`);
    // 036: the log says which path moved the date, not just that it moved.
    await tx.unsafe(`select set_config('app.subscription_reason', 'code_claim', true)`);

    // The grant comes from the code, never from a default: the subscription
    // extends by exactly the length he chose when he issued it. `greatest` keeps a
    // renewal from shortening a subscription that still has time on it.
    await tx.unsafe(
      `update accounts
          set state = 'active',
              -- 031: current_date is the database's date (UTC on Neon), and a
              -- claim between midnight and 02:00 Cairo landed on the day before,
              -- so the period ended a day early. The date comes from Cairo, like
              -- the rest of this path.
              paid_until = greatest(coalesce(paid_until, $3::date), $3::date) + $2::int,
              last_login_at = now()
        where id = $1::uuid`,
      [session.account.id, row!.grantDays, cairoToday()],
    );

    // 037: the renewal says so, in the app. A notice that is already there for this
    // exact end date is not written twice, so a retried claim cannot leave two.
    await tx.unsafe(`select notify_subscription_extended_once($1::uuid, (select paid_until from accounts where id = $1::uuid))`, [
      session.account.id,
    ]);

    const fresh = await tx.unsafe<{ id: string; paid_until: string | null }[]>(
      `select id::text as id, paid_until::text as paid_until from accounts where id = $1::uuid`,
      [session.account.id],
    );
    if (!fresh[0]) throw new ApiError(500, 'account_missing', 'تعذّر تفعيل الحساب.');
      const account = { ...session.account, state: 'active' as const, paidUntil: fresh[0].paid_until };
      return { account, snapshot: await snapshotAfter(tx, account, session.claims.sid, env) };
    });
  } catch (error) {
    if (failedCodeId !== null) {
      // Outside the rolled-back transaction, on its own connection: the attempt
      // is recorded even though the request was refused. It runs inside the
      // account's own scope (bumpCodeAttempts), because `access_codes` is under
      // row-level security and the unscoped statement this used to be updated
      // zero rows - the counter stayed at zero and five guesses never burned the
      // code. The new count is read back, so that cannot pass silently again.
      let counted = 0;
      try {
        counted = await withAccount(ctx.db(), session.account.id, (tx) =>
          bumpCodeAttempts(tx, failedCodeId as string),
        );
      } catch {
        logWorkerError('code_counter_failed');
      }
      if (counted === 0) {
        // Not counted means the guess was free, and a free guess is the defect.
        // Say so instead of answering as if the attempt had been recorded.
        logWorkerError('code_attempt_not_counted');
        throw new ApiError(503, 'code_attempt_not_counted', 'تعذّر تسجيل المحاولة. حاول بعد لحظات.');
      }
      try {
        await recordFailure(ctx.db(), throttleSubject);
      } catch {
        logWorkerError('code_counter_failed');
      }
    }
    throw error;
  }

  return json({ account: accountSummary(result.account), snapshot: result.snapshot });
}
