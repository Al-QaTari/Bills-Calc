import { ApiError, jsonError } from './errors';
import { allowedOrigins, corsHeaders, withCors } from './cors';
import { health } from './handlers/health';
import { getMe, postGoogle, postLogout, postVerify } from './handlers/auth';
import type { Env } from './env';

async function route(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  const method = request.method.toUpperCase();
  const key = `${method} ${pathname.replace(/\/+$/, '') || '/'}`;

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
    case 'POST /v1/auth/code':
      throw new ApiError(501, 'not_implemented', 'لم يُبنَ بعد.');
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
