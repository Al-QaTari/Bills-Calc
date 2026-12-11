import { ApiError, jsonError } from './errors';
import { allowedOrigins, corsHeaders, withCors } from './cors';
import { applyCachePolicy } from './cache';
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
import { getSnapshot } from './handlers/snapshot';
import { postDeleteAccount } from './handlers/account';
import { postMarkRead } from './handlers/notifications';
import { deleteBill, patchBill, postBill, postConfirm, postPreview } from './handlers/ledger';
import type { Env } from './env';

type Params = Record<string, string>;
type Handler = (request: Request, env: Env, params: Params) => Promise<Response>;

interface Route {
  method: string;
  pattern: RegExp;
  handler: Handler;
}

const routes: Route[] = [
  { method: 'GET', pattern: /^\/v1\/health$/, handler: (_r, env) => Promise.resolve(health(env)) },
  { method: 'POST', pattern: /^\/v1\/auth\/google$/, handler: (r, env) => postGoogle(r, env) },
  { method: 'POST', pattern: /^\/v1\/auth\/code$/, handler: (r, env) => postClaimCode(r, env) },
  { method: 'GET', pattern: /^\/v1\/me$/, handler: (r, env) => getMe(r, env) },
  { method: 'POST', pattern: /^\/v1\/auth\/logout$/, handler: (r, env) => postLogout(r, env) },
  { method: 'POST', pattern: /^\/v1\/account\/delete$/, handler: (r, env) => postDeleteAccount(r, env) },
  { method: 'POST', pattern: /^\/v1\/notifications\/read$/, handler: (r, env) => postMarkRead(r, env) },
  { method: 'GET', pattern: /^\/v1\/snapshot$/, handler: (r, env) => getSnapshot(r, env) },
  { method: 'POST', pattern: /^\/v1\/ledger\/preview$/, handler: (r, env) => postPreview(r, env) },
  { method: 'POST', pattern: /^\/v1\/ledger\/bills$/, handler: (r, env) => postBill(r, env) },
  {
    method: 'PATCH',
    pattern: /^\/v1\/ledger\/bills\/([^/]+)$/,
    handler: (r, env, p) => patchBill(r, env, p.id ?? ''),
  },
  {
    method: 'DELETE',
    pattern: /^\/v1\/ledger\/bills\/([^/]+)$/,
    handler: (r, env, p) => deleteBill(r, env, p.id ?? ''),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/ledger\/bills\/([^/]+)\/confirm$/,
    handler: (r, env, p) => postConfirm(r, env, p.id ?? ''),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/requests\/([^/]+)\/approve$/,
    handler: (r, env, p) => postApprove(r, env, p.id ?? ''),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/requests\/([^/]+)\/reject$/,
    handler: (r, env, p) => postReject(r, env, p.id ?? ''),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/accounts\/([^/]+)\/code$/,
    handler: (r, env, p) => postIssueCode(r, env, p.id ?? ''),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/accounts\/([^/]+)\/suspend$/,
    handler: (r, env, p) => postSuspend(r, env, p.id ?? ''),
  },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/accounts\/([^/]+)\/resume$/,
    handler: (r, env, p) => postResume(r, env, p.id ?? ''),
  },
  {
    method: 'PATCH',
    pattern: /^\/v1\/admin\/accounts\/([^/]+)\/subscription$/,
    handler: (r, env, p) => patchSubscription(r, env, p.id ?? ''),
  },
  { method: 'GET', pattern: /^\/v1\/admin\/db$/, handler: (r, env) => getDbDiagnostics(r, env) },
  {
    method: 'POST',
    pattern: /^\/v1\/admin\/accounts\/([^/]+)\/remind$/,
    handler: (r, env, p) => postRemind(r, env, p.id ?? ''),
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

async function route(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  const path = pathname.replace(/\/+$/, '') || '/';
  const found = match(request.method.toUpperCase(), path);
  if (!found) throw new ApiError(404, 'not_found', 'المسار غير موجود.');
  return found.route.handler(request, env, found.params);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get('origin');
    const allowed = allowedOrigins(env);

    if (request.method.toUpperCase() === 'OPTIONS') {
      return applyCachePolicy(
        new Response(null, { status: 204, headers: corsHeaders(origin, allowed) }),
      );
    }

    let response: Response;
    try {
      response = await route(request, env);
    } catch (error) {
      if (error instanceof ApiError) {
        response = jsonError(error);
      } else {
        console.error('unhandled', error);
        response = jsonError(new ApiError(500, 'internal', 'حدث خطأ غير متوقع.'));
      }
    }
    // Every response, including a 304 and every error, leaves through here.
    return applyCachePolicy(withCors(response, origin, allowed));
  },
};
