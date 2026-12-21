import type { Env } from '../env';
import type { RequestContext } from '../request-context';

/**
 * Liveness only. Deliberately never touches the database, so it still answers
 * when Neon is asleep or suspended. That is how the app tells "the API is up,
 * the data is not" apart from "everything is down".
 */
export function health(env: Env): Response {
  return Response.json({
    status: 'ok',
    service: 'bills-calc-api',
    version: env.SERVICE_VERSION ?? '0.1.0',
    time: new Date().toISOString(),
  });
}

/**
 * Readiness: the one health answer that touches the database.
 *
 * Row 19: the post-deploy smoke test only called /v1/health, which is liveness by
 * design and never opens a connection - so a Worker deployed with a bad
 * DB_URL, a suspended Neon project or a missing migration passed every smoke
 * check. This route runs one statement through the same client the handlers use
 * and says plainly whether the database answered. 503, not 500: nothing is wrong
 * with the request.
 */
export async function healthDb(ctx: RequestContext): Promise<Response> {
  const time = new Date().toISOString();
  try {
    await ctx.db()`select 1 as ok`;
    return Response.json({ status: 'ok', database: 'ok', time });
  } catch (error) {
    // The type only: a driver error can carry the connection string (row 5 of the
    // batch-1 findings was the same mistake in Python).
    return Response.json(
      { status: 'error', database: 'unreachable', error: (error as Error)?.name ?? 'Error', time },
      { status: 503 },
    );
  }
}
