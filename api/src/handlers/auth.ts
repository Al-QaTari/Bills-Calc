import { ApiError } from '../errors';
import { json, readJson } from '../http';
import { withAccount } from '../db';
import { snapshotAfter } from './snapshot';
import { accountSummary, mayCreateAccount, postgresAccounts } from '../accounts';
import type { Account, AccountStore } from '../accounts';
import { verifyGoogleIdToken } from '../google';
import { signSession, verifySession } from '../session';
import { assertCodeShape, claimCode, type CodeRow } from '../codes';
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
  const claims = await verifySession(token, env.SESSION_SECRET);
  const store = postgresAccounts(ctx.db());
  const account = await store.getById(claims.sub);
  if (!account) throw new ApiError(401, 'session_invalid', 'الجلسة غير صالحة.');
  if (account.sessionVersion !== claims.sv) {
    throw new ApiError(401, 'session_revoked', 'تم إنهاء هذه الجلسة، سجّل الدخول من جديد.');
  }
  return { claims, account, store };
}

/** Admin actions are his alone, checked before anything else happens. */
export function requireAdmin(session: Session): void {
  if (!session.account.isAdmin) {
    throw new ApiError(403, 'not_admin', 'هذا الإجراء للمدير فقط.');
  }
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
  const body = await readJson<{ idToken?: string }>(request);
  if (!body.idToken) throw new ApiError(400, 'id_token_missing', 'رمز تسجيل الدخول مطلوب.');

  // Bind the store first: a deployment without a database should say so at once,
  // rather than after a round trip to Google.
  const store = postgresAccounts(ctx.db());
  const identity = await verifyGoogleIdToken(body.idToken, { clientId: env.GOOGLE_CLIENT_ID });

  let account = await store.findByGoogleSub(identity.sub);
  if (!account) {
    const decision = mayCreateAccount(env, identity);
    if (!decision.allowed) throw provisioningError(env, identity);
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

export async function getMe(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  return json({
    account: accountSummary(session.account),
    permissions: { canWriteLedger: session.account.state === 'active' },
  });
}

export async function postLogout(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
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
  if (session.account.state !== 'pendingApproval') {
    throw new ApiError(400, 'already_active', 'هذا الحساب مفعّل بالفعل.');
  }
  const body = await readJson<{ code?: string }>(request);
  const submitted = assertCodeShape(body.code);

  const result = await withAccount(ctx.db(), session.account.id, async (tx) => {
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
    const claim = await claimCode(row, submitted, env.SESSION_SECRET);

    if (!claim.ok) {
      if (row) {
        await tx.unsafe(`update access_codes set attempts = attempts + 1 where id = $1::uuid`, [row.id]);
      }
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
    return { account, snapshot: await snapshotAfter(tx, account, session.claims.sid) };
  });

  return json({ account: accountSummary(result.account), snapshot: result.snapshot });
}
