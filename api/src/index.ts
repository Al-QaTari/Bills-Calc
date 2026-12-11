import { ApiError, jsonError } from './errors';
import { allowedOrigins, corsHeaders, withCors } from './cors';
import { health } from './handlers/health';
import { getMe, postGoogle, postLogout, postVerify } from './handlers/auth';
import { postPreview } from './handlers/ledger';
import { getSnapshot } from './handlers/snapshot';
import { confirmBill, deleteBill, patchBill, postBill } from './handlers/bills';
import { postCode } from './handlers/code';
import { approveRequest, rejectRequest } from './handlers/admin';
import type { Env } from './env';

async function route(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  const method = request.method.toUpperCase();
  const key = `${method} ${pathname.replace(/\/+$/, '') || '/'}`;

  // Paths that carry a bill id, before the exact-match switch below.
  const billPath = /^\/v1\/ledger\/bills\/([^/]+)(\/confirm)?$/.exec(pathname);
  if (billPath) {
    const id = billPath[1];
    const isConfirm = Boolean(billPath[2]);
    if (!isConfirm && method === 'PATCH') return patchBill(request, env, id);
    if (!isConfirm && method === 'DELETE') return deleteBill(request, env, id);
    if (isConfirm && method === 'POST') return confirmBill(request, env, id);
  }

  // Admin requests: approve or reject a pending signup.
  const adminPath = /^\/v1\/admin\/requests\/([^/]+)\/(approve|reject)$/.exec(pathname);
  if (adminPath && method === 'POST') {
    const [, id, action] = adminPath;
    return action === 'approve'
      ? approveRequest(request, env, id)
      : rejectRequest(request, env, id);
  }

  switch (key) {
    case 'GET /v1/health':
      return health(env);
    case 'POST /v1/auth/google':
      return postGoogle(request, env);
    case 'POST /v1/auth/verify':
      return postVerify(request, env);
    case 'GET /v1/me':
      return getMe(request, env);
    case 'POST /v1/auth/logout':
      return postLogout(request, env);
    case 'GET /v1/snapshot':
      return getSnapshot(request, env);
    case 'POST /v1/ledger/bills':
      return postBill(request, env);
    case 'POST /v1/ledger/preview':
      return postPreview(request, env);
    case 'POST /v1/auth/code':
      return postCode(request, env);
    default:
      throw new ApiError(404, 'not_found', 'المسار غير موجود.');
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get('origin');
    const allowed = allowedOrigins(env);

    if (request.method.toUpperCase() === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin, allowed) });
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
    return withCors(response, origin, allowed);
  },
};
