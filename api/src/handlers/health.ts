import type { Env } from '../env';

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
