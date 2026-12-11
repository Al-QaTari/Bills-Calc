import { ApiError, jsonError, mapDatabaseError } from './errors';
import { allowedOrigins, corsHeaders, withCors } from './cors';
import { applyCachePolicy } from './cache';
import { createContext, type RequestContext } from './request-context';
import { isConnectionError } from './db';
import { health } from './handlers/health';
import { getMe, postClaimCode, postGoogle, postLogout } from './handlers/auth';
import {
  getDbDiagnostics,
  patchSubscription,
  postApprove,
  postIssueCode,
  postReject,
  postRemind,
  postResume,
  postSuspend,
} from './handlers/admin';
import { getSnapshot, postRefresh } from './handlers/snapshot';
import { postScrape } from './handlers/scrape';
import { postDeleteAccount } from './handlers/account';
import { postMarkRead } from './handlers/notifications';
import { deleteBill, getExport, patchBill, postBill, postConfirm, postPreview } from './handlers/ledger';
import type { Env } from './env';

type Params = Record<string, string>;
type Handler = (request: Request, env: Env, params: Params, ctx: RequestContext) => Promise<Response>;

interface Route {
  method: string;
  pattern: RegExp;
  handler: Handler;
}

const routes: Route[] = [
  { method: 'GET', pattern: /^\/v1\/health$/, handler: (_r, env) => Promise.resolve(health(env)) },
  { method: 'POST', pattern: /^\/v1\/auth\/google$/, handler: (r, env, _p, ctx) => postGoogle(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/auth\/code$/, handler: (r, env, _p, ctx) => postClaimCode(r, env, ctx) },
  { method: 'GET', pattern: /^\/v1\/me$/, handler: (r, env, _p, ctx) => getMe(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/auth\/logout$/, handler: (r, env, _p, ctx) => postLogout(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/account\/delete$/, handler: (r, env, _p, ctx) => postDeleteAccount(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/notifications\/read$/, handler: (r, env, _p, ctx) => postMarkRead(r, env, ctx) },
  { method: 'GET', pattern: /^\/v1\/snapshot$/, handler: (r, env, _p, ctx) => getSnapshot(r, env, ctx) },
  { method: 'GET', pattern: /^\/v1\/ledger\/export$/, handler: (r, env, _p, ctx) => getExport(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/ledger\/preview$/, handler: (r, env, _p, ctx) => postPreview(r, env, ctx) },
  { method: 'POST', pattern: /^\/v1\/ledger\/bills$/, handler: (r, env, _p, ctx) => postBill(r, env, ctx) },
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
  { method: 'GET', pattern: /^\/v1\/admin\/db$/, handler: (r, env, _p, ctx) => getDbDiagnostics(r, env, ctx) },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/accounts\/([^/]+)\/remind$/,
    handler: (r, env, p, ctx) => postRemind(r, env, p.id ?? '', ctx),
  },
];

function match(method: string, pathname: string): { route: Route; params: Params } | null {
  for (const route of routes) {
    if (route.method !== method) continue;
    const found = route.pattern.exec(pathname);
    if (found) return { route, params: found[1] ? { id: decodeURIComponent(found[1]) } : {} };
  }
  return null;
}

async function route(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const { pathname } = new URL(request.url);
  const path = pathname.replace(/\/+$/, '') || '/';
  const found = match(request.method.toUpperCase(), path);
  if (!found) throw new ApiError(404, 'not_found', 'المسار غير موجود.');
  return found.route.handler(request, env, found.params, ctx);
}

export default {
  async fetch(request: Request, env: Env, executionCtx: ExecutionContext): Promise<Response> {
    const origin = request.headers.get('origin');
    const allowed = allowedOrigins(env);
    const { ctx, close } = createContext(env, executionCtx);

    if (request.method.toUpperCase() === 'OPTIONS') {
      close();
      return applyCachePolicy(
        new Response(null, { status: 204, headers: corsHeaders(origin, allowed) }),
      );
    }

    let response: Response;
    try {
      response = await route(request, env, ctx);
    } catch (error) {
      if (error instanceof ApiError) {
        response = jsonError(error);
      } else if (mapDatabaseError(error)) {
        // A schema mismatch or a duplicate key: say which, rather than "unexpected".
        const mapped = mapDatabaseError(error)!;
        console.error('database rejected the statement', error);
        response = jsonError(mapped);
      } else if (isConnectionError(error)) {
        // A query that ran outside a transaction (the account lookups) lost its
        // connection. That is an outage, not a bug: say so as a 503.
        console.error('connection lost', error);
        response = jsonError(
          new ApiError(503, 'db_connection_lost', 'تعذّر الوصول إلى قاعدة البيانات الآن. حاول بعد لحظات.'),
        );
      } else {
        console.error('unhandled', error);
        response = jsonError(new ApiError(500, 'internal', 'حدث خطأ غير متوقع.'));
      }
    }

    // Close the request's connection after the response is on its way, then make
    // sure nothing downstream may store the result.
    close();
    return applyCachePolicy(withCors(response, origin, allowed));
  },
};
