import { deleteDevice, getDevices } from './handlers/devices';
import { getFees, postFees, postFeesPreview } from './handlers/fees';
import { logWorkerError, logWorkerEvent } from './logging';
export { databaseErrorLog } from './logging';
import { ApiError, jsonError, mapDatabaseError } from './errors';
import { allowedOrigins, corsHeaders, withCors } from './cors';
import { originVerdictFor } from './csrf';
import { applyCachePolicy } from './cache';
import { createContext, type RequestContext } from './request-context';
import { assertNotReadOnly } from './read-only';
import { createDb, isConnectionError } from './db';
import { health, healthDb } from './handlers/health';
import { getFeed } from './handlers/feed';
import { getMe, postClaimCode, postGoogle, postLogout } from './handlers/auth';
import {
  getAuditLog,
  getDbDiagnostics,
  getGate,
  postGate,
  patchSubscription,
  postApprove,
  postBlock,
  postUnblock,
  postPurgeAccount,
  postIssueCode,
  postReject,
  postRemind,
  postResume,
  postSuspend,
} from './handlers/admin';
import { getSnapshot, postRefresh } from './handlers/snapshot';
import { postScrape } from './handlers/scrape';
import { postInvestmentPreview } from './handlers/investment';
import {
  deleteTelegramLink,
  postTelegramLink,
  postTelegramSelfTest,
  postTelegramSend,
  postTelegramWebhook,
} from './handlers/telegram';
import { getAccountExport, postConsent, postDeleteAccount } from './handlers/account';
import {
  getNotificationPrefs,
  patchNotificationPrefs,
  postClear,
  postMarkRead,
  postPhoneAlertTested,
} from './handlers/notifications';
import {
  deleteBill,
  wipeBills,
  getBillsPage,
  getEntriesPage,
  getExport,
  getTrash,
  deleteTrashedBill,
  postRestoreBill,
  purgeAuthThrottle,
  purgeExpiredBillExports,
  purgeExpiredTrash,
  patchBill,
  postBill,
  postConfirm,
  postPreview,
  postSecondaryPreview,
} from './handlers/ledger';
import type { Env } from './env';
import {
  adminTelegramChat,
  expireLapsedSubscriptions,
  expiryAlertText,
  expiringSubscriptions,
  markExpiryAlerted,
  notifyAdminExpiry,
  warnExpiringSubscriptions,
} from './accounts';
import { sendTelegramMessage } from './telegram';
import { pruneApiThrottle } from './api-throttle';
import { cairoToday } from './market';

type Params = Record<string, string>;
type Handler = (request: Request, env: Env, params: Params, ctx: RequestContext) => Promise<Response>;

interface Route {
  method: string;
  pattern: RegExp;
  handler: Handler;
}

export const routes: Route[] = [
  { method: 'GET', pattern: /^\/v1\/health$/, handler: (_r, env) => Promise.resolve(health(env)) },
  // Readiness: the same check, plus the database. Unauthenticated like liveness,
  // and it returns nothing but ok/unreachable.
  { method: 'GET', pattern: /^\/v1\/health\/db$/, handler: (_r, _env, _p, ctx) => healthDb(ctx) },
  { method: 'GET', pattern: /^\/v1\/feed$/, handler: (r, env, _p, ctx) => getFeed(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/auth\/google$/, handler: (r, env, _p, ctx) => postGoogle(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/auth\/code$/, handler: (r, env, _p, ctx) => postClaimCode(r, env, ctx) },
  { method: 'GET', pattern: /^\/v1\/me$/, handler: (r, env, _p, ctx) => getMe(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/auth\/logout$/, handler: (r, env, _p, ctx) => postLogout(r, env, ctx) },
  { method: 'GET', pattern: /^\/v1\/account\/devices$/, handler: (r, env, _p, ctx) => getDevices(r, env, ctx) },
  { method: 'DELETE', pattern: /^\/v1\/account\/devices\/([^/]+)$/, handler: (r, env, p, ctx) => deleteDevice(r, env, ctx, p.id ?? '') },
  { method: 'GET', pattern: /^\/v1\/account\/export$/, handler: (r, env, _p, ctx) => getAccountExport(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/account\/delete$/, handler: (r, env, _p, ctx) => postDeleteAccount(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/account\/consent$/, handler: (r, env, _p, ctx) => postConsent(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/notifications\/read$/, handler: (r, env, _p, ctx) => postMarkRead(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/notifications\/clear$/, handler: (r, env, _p, ctx) => postClear(r, env, ctx) },
  {
    method: 'POST',
    pattern: /^\/v1\/account\/phone-alerts\/tested$/,
    handler: (r, env, _p, ctx) => postPhoneAlertTested(r, env, ctx),
  },
  { method: 'GET', pattern: /^\/v1\/account\/notifications\/prefs$/, handler: (r, env, _p, ctx) => getNotificationPrefs(r, env, ctx) },
  { method: 'PATCH', pattern: /^\/v1\/account\/notifications\/prefs$/, handler: (r, env, _p, ctx) => patchNotificationPrefs(r, env, ctx) },
  { method: 'GET', pattern: /^\/v1\/snapshot$/, handler: (r, env, _p, ctx) => getSnapshot(r, env, ctx) },
  { method: 'GET', pattern: /^\/v1\/ledger\/export$/, handler: (r, env, _p, ctx) => getExport(r, env, ctx) },
  { method: 'GET', pattern: /^\/v1\/ledger\/bills$/, handler: (r, env, _p, ctx) => getBillsPage(r, env, ctx) },
  { method: 'GET', pattern: /^\/v1\/ledger\/trash$/, handler: (r, env, _p, ctx) => getTrash(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/ledger\/trash\/([^/]+)\/restore$/, handler: (r, env, p, ctx) => postRestoreBill(r, env, p.id ?? '', ctx) },
  { method: 'DELETE', pattern: /^\/v1\/ledger\/trash\/([^/]+)$/, handler: (r, env, p, ctx) => deleteTrashedBill(r, env, p.id ?? '', ctx) },
  { method: 'GET', pattern: /^\/v1\/ledger\/entries$/, handler: (r, env, _p, ctx) => getEntriesPage(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/ledger\/investment-preview$/, handler: (r, env, _p, ctx) => postInvestmentPreview(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/ledger\/secondary-preview$/, handler: (r, env, _p, ctx) => postSecondaryPreview(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/ledger\/preview$/, handler: (r, env, _p, ctx) => postPreview(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/ledger\/bills$/, handler: (r, env, _p, ctx) => postBill(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/ledger\/wipe$/, handler: (r, env, _p, ctx) => wipeBills(r, env, ctx) },
  {
    method: 'PATCH',
    pattern: /^\/v1\/ledger\/bills\/([^/]+)$/,
    handler: (r, env, p, ctx) => patchBill(r, env, p.id ?? '', ctx),
  },
  {
    method: 'DELETE',
    pattern: /^\/v1\/ledger\/bills\/([^/]+)$/,
    handler: (r, env, p, ctx) => deleteBill(r, env, p.id ?? '', ctx),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/ledger\/bills\/([^/]+)\/confirm$/,
    handler: (r, env, p, ctx) => postConfirm(r, env, p.id ?? '', ctx),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/requests\/([^/]+)\/approve$/,
    handler: (r, env, p, ctx) => postApprove(r, env, p.id ?? '', ctx),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/requests\/([^/]+)\/reject$/,
    handler: (r, env, p, ctx) => postReject(r, env, p.id ?? '', ctx),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/accounts\/([^/]+)\/code$/,
    handler: (r, env, p, ctx) => postIssueCode(r, env, p.id ?? '', ctx),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/accounts\/([^/]+)\/block$/,
    handler: (r, env, p, ctx) => postBlock(r, env, p.id ?? '', ctx),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/accounts\/([^/]+)\/unblock$/,
    handler: (r, env, p, ctx) => postUnblock(r, env, p.id ?? '', ctx),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/accounts\/([^/]+)\/purge$/,
    handler: (r, env, p, ctx) => postPurgeAccount(r, env, p.id ?? '', ctx),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/accounts\/([^/]+)\/suspend$/,
    handler: (r, env, p, ctx) => postSuspend(r, env, p.id ?? '', ctx),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/accounts\/([^/]+)\/resume$/,
    handler: (r, env, p, ctx) => postResume(r, env, p.id ?? '', ctx),
  },
  {
    method: 'PATCH',
    pattern: /^\/v1\/admin\/accounts\/([^/]+)\/subscription$/,
    handler: (r, env, p, ctx) => patchSubscription(r, env, p.id ?? '', ctx),
  },
  { method: 'POST', pattern: /^\/v1\/admin\/refresh$/, handler: (r, env, _p, ctx) => postRefresh(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/admin\/scrape$/, handler: (r, env, _p, ctx) => postScrape(r, env, ctx) },
  { method: 'GET', pattern: /^\/v1\/admin\/fees$/, handler: (r, env, _p, ctx) => getFees(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/admin\/fees$/, handler: (r, env, _p, ctx) => postFees(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/admin\/fees\/preview$/, handler: (r, env, _p, ctx) => postFeesPreview(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/account\/telegram\/link$/, handler: (r, env, _p, ctx) => postTelegramLink(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/telegram\/webhook\/([^/]+)$/, handler: (r, env, p, ctx) => postTelegramWebhook(r, env, p.id ?? '', ctx) },
  { method: 'POST', pattern: /^\/v1\/account\/telegram\/test$/, handler: (r, env, _p, ctx) => postTelegramSelfTest(r, env, ctx) },
  {
    method: 'DELETE',
    pattern: /^\/v1\/account\/telegram\/link$/,
    handler: (r, env, _p, ctx) => deleteTelegramLink(r, env, ctx),
  },
  { method: 'GET', pattern: /^\/v1\/admin\/db$/, handler: (r, env, _p, ctx) => getDbDiagnostics(r, env, ctx) },
  { method: 'GET', pattern: /^\/v1\/admin\/gate$/, handler: (r, env, _p, ctx) => getGate(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/admin\/gate$/, handler: (r, env, _p, ctx) => postGate(r, env, ctx) },
  { method: 'GET', pattern: /^\/v1\/admin\/audit$/, handler: (r, env, _p, ctx) => getAuditLog(r, env, ctx) },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/accounts\/([^/]+)\/remind$/,
    handler: (r, env, p, ctx) => postRemind(r, env, p.id ?? '', ctx),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/telegram\/send$/,
    handler: (r, env, _p, ctx) => postTelegramSend(r, env, ctx),
  },
];

/**
 * Headers every answer carries, whatever its status.
 *
 * The Worker answers JSON and files and never a page, so the policy is the
 * strictest one available: nothing may be loaded or framed from it, and no
 * base or form target may be adopted. HSTS is what keeps the first request of
 * a visit from travelling over http before the redirect happens, and nosniff
 * stops a browser from guessing a type this API did not declare.
 */
const CONTENT_SECURITY_POLICY =
  "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function securityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  headers.set('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function match(method: string, pathname: string): { route: Route; params: Params } | null {
  for (const route of routes) {
    if (route.method !== method) continue;
    const found = route.pattern.exec(pathname);
    if (found) {
      return { route, params: found[1] ? { id: pathParam(found[1]) } : {} };
    }
  }
  return null;
}

/**
 * One path parameter, decoded. A stray `%` or a truncated escape used to throw
 * URIError out of the router and reach the caller as a 500 with no body - a
 * malformed id is the caller's mistake, so it answers as one (row 26).
 */
function pathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ApiError(400, 'invalid_path', 'المعرّف في المسار غير صالح.');
  }
}

async function route(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const { pathname } = new URL(request.url);
  const path = pathname.replace(/\/+$/, '') || '/';
  // The emergency brake, before any handler runs: a read passes, a write is
  // refused with a message the app shows as it is (src/read-only.ts).
  assertNotReadOnly(request.method, path, env);
  // The CSRF gate: an unsafe request that would be authenticated by the session
  // cookie must name an origin this API serves (src/csrf.ts says what is exempt and
  // why). It runs before the route is chosen, so a route added later cannot forget
  // it, and before any handler touches the database.
  const verdict = originVerdictFor(request, env);
  if (verdict.problem !== null) {
    throw new ApiError(403, 'origin_refused', 'الطلب من مصدر غير مسموح.');
  }
  const found = match(request.method.toUpperCase(), path);
  if (!found) throw new ApiError(404, 'not_found', 'المسار غير موجود.');
  return found.route.handler(request, env, found.params, ctx);
}

export default {
  /**
   * أ٢: the daily sweep. Each job is separate, so one failure never skips the
   * others, and each is logged with a fixed code and retried by the next run.
   */
  async scheduled(_event: unknown, env: Env, _ctx: ExecutionContext): Promise<void> {
    const db = createDb(env);
    try {
      const removed = await purgeExpiredTrash(db);
      if (removed > 0) logWorkerEvent('trash_purged', { removed });
    } catch {
      logWorkerError('trash_purge_failed');
    }
    try {
      // The sign-in throttle kept one row per address forever, and the recovery
      // copies of deleted bills were never removed at all (031).
      const pruned = await purgeAuthThrottle(db);
      if (pruned > 0) logWorkerEvent('throttle_pruned', { removed: pruned });
    } catch {
      logWorkerError('throttle_prune_failed');
    }
    try {
      const purged = await purgeExpiredBillExports(db);
      if (purged > 0) logWorkerEvent('bill_exports_purged', { removed: purged });
    } catch {
      logWorkerError('bill_exports_purge_failed');
    }
    try {
      // A lapsed subscription becomes 'readOnly' once its grace month is over
      // (023). requireReadable/requireWritable already apply the rule on the
      // date itself, so this only brings the stored row, and the admin panel,
      // in line with it.
      const lapsed = await expireLapsedSubscriptions(db, cairoToday());
      if (lapsed > 0) logWorkerEvent('subscriptions_expired', { lapsed });
    } catch {
      logWorkerError('subscription_sweep_failed');
    }
    try {
      // The expiry warning, inside the app only: one notification row per
      // subscription period, written when the date is inside the window. Nothing
      // goes to Telegram.
      const warned = await warnExpiringSubscriptions(db, cairoToday());
      // Its own event code (row 28): the sweep's log said "subscriptions_expired"
      // for a warning, so a dashboard counting expiries counted warnings too.
      if (warned > 0) logWorkerEvent('subscriptions_expiring_warned', { warned });
    } catch {
      logWorkerError('subscription_sweep_failed');
    }
    try {
      // 058: the other half of the warning. The customer hears inside the app; he
      // hears on Telegram, once per customer per subscription period. The period is
      // marked only after the message goes out, so a failed send is retried by the
      // next sweep instead of being lost.
      const chat = await adminTelegramChat(db);
      const expiring = await expiringSubscriptions(db, cairoToday());
      // 059: no chat is not "nothing to do". It is a warning that would vanish, so
      // it says so once per sweep and goes into the app instead.
      if (expiring.length > 0 && chat === null) {
        logWorkerEvent('expiry_alert_no_chat', { pending: expiring.length });
      }
      for (const alert of expiring) {
        try {
          if (chat !== null) {
            await sendTelegramMessage(env, chat, expiryAlertText(alert));
            await markExpiryAlerted(db, alert.accountId, alert.paidUntil);
          } else {
            await notifyAdminExpiry(db, alert);
          }
        } catch {
          logWorkerError('expiry_alert_failed');
        }
      }
    } catch {
      logWorkerError('expiry_alert_failed');
    }
    try {
      const pruned = await pruneApiThrottle(db);
      if (pruned > 0) logWorkerEvent('api_throttle_pruned', { pruned });
    } catch {
      logWorkerError('api_throttle_prune_failed');
    }
  },

  async fetch(request: Request, env: Env, executionCtx: ExecutionContext): Promise<Response> {
    const origin = request.headers.get('origin');
    const allowed = allowedOrigins(env);
    const { ctx, close } = createContext(env, executionCtx);

    if (request.method.toUpperCase() === 'OPTIONS') {
      close();
      return securityHeaders(
        applyCachePolicy(
          new Response(null, { status: 204, headers: corsHeaders(origin, allowed) }),
        ),
      );
    }

    let response: Response;
    try {
      response = await route(request, env, ctx);
    } catch (error) {
      // One call: this used to run mapDatabaseError twice, once to test and once
      // to use, and the second call did the same parsing again on every failed
      // request (row 59).
      const mapped = error instanceof ApiError ? null : mapDatabaseError(error);
      if (error instanceof ApiError) {
        response = jsonError(error);
      } else if (mapped !== null) {
        // A schema mismatch or a duplicate key: say which, rather than "unexpected".
        // The driver's message can carry a row's values (an email, a Google
        // subject) and this log ships to Cloudflare, so only the code is kept.
        logWorkerError('database_rejected', error);
        response = jsonError(mapped);
      } else if (isConnectionError(error)) {
        // A query that ran outside a transaction (the account lookups) lost its
        // connection. That is an outage, not a bug: say so as a 503.
        logWorkerError('database_disconnected', error);
        response = jsonError(
          new ApiError(503, 'db_connection_lost', 'تعذّر الوصول إلى قاعدة البيانات الآن. حاول بعد لحظات.'),
        );
      } else {
        logWorkerError('uncaught_error');
        response = jsonError(new ApiError(500, 'internal', 'حدث خطأ غير متوقع.'));
      }
    }

    // Close the request's connection after the response is on its way, then make
    // sure nothing downstream may store the result.
    close();
    return securityHeaders(applyCachePolicy(withCors(response, origin, allowed)));
  },
};
