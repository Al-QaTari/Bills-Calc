import { ApiError } from '../errors';
import { json, readJson } from '../http';
import { db } from '../db';
import { requireSession } from './auth';
import type { SessionDeps } from './auth';
import { assertPending, postgresCodes } from '../codes_store';
import { assertCodeShape, claimError } from '../codes';
import type { CodeStore } from '../codes';
import type { Env } from '../env';

export interface CodeDeps extends SessionDeps {
  codes?: CodeStore;
}

/**
 * POST /v1/auth/code
 *
 * The pending account types the code the admin issued and becomes active. The
 * session token it already holds stays valid: activation does not bump the
 * session version, so the app can call /v1/snapshot immediately after.
 */
export async function postCode(
  request: Request,
  env: Env,
  deps: CodeDeps = {},
): Promise<Response> {
  const session = await requireSession(request, env, deps);
  assertPending(session.account.state);

  const body = await readJson<{ code?: string }>(request);
  const code = assertCodeShape(body.code);

  const codes = deps.codes ?? postgresCodes(db(env));
  const result = await codes.claim(session.account.id, code);
  if (result !== 'ok') throw claimError(result);

  await codes.activate(session.account.id);
  return json({ ok: true, state: 'active' });
}
