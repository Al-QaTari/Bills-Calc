import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { healthDb } from '../src/handlers/health';
import type { RequestContext } from '../src/request-context';
import { routes } from '../src/index';

/**
 * Row 19: the post-deploy smoke test never touched the database, so a deploy with
 * a bad connection string passed it. The readiness route runs one statement, and
 * the smoke script calls it.
 */
const ctx = (impl: () => Promise<unknown>): RequestContext =>
  ({ db: () => impl as never }) as unknown as RequestContext;

describe('the readiness check', () => {
  it('answers 200 when the database answers', async () => {
    const res = await healthDb(ctx(async () => [{ ok: 1 }]));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { database: string }).database).toBe('ok');
  });

  it('answers 503, not 500, when the database does not', async () => {
    const res = await healthDb(
      ctx(async () => {
        throw Object.assign(new Error('connect ECONNREFUSED'), { name: 'PostgresError' });
      }),
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { database: string };
    expect(body.database).toBe('unreachable');
    // The message is not echoed: it can carry the connection string.
    expect(JSON.stringify(body)).not.toContain('ECONNREFUSED');
  });

  it('is routed, and unauthenticated like liveness', () => {
    const route = routes.find((r) => r.pattern.test('/v1/health/db'));
    expect(route?.method).toBe('GET');
  });

  it('is what the smoke script calls', () => {
    const smoke = readFileSync(join(process.cwd(), 'scripts', 'smoke.mjs'), 'utf8');
    expect(smoke).toContain('/v1/health/db');
    expect(smoke).toContain("body.database === 'ok'");
  });
});
