import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/errors';
import { dispatchScrape } from '../src/handlers/scrape';

const TOKEN = 'github_pat_test_token_not_a_real_one';
const REPO = 'Al-QaTari/Bills-Calc';

interface Call {
  url: string;
  method: string;
  body: string | undefined;
}

/**
 * A GitHub stand-in: the handler decides what each call answers, and every call
 * is recorded so a test can prove what was and was not sent.
 */
function github(handler: (call: Call, index: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: unknown, init: RequestInit = {}) => {
    const call: Call = {
      url: String(input),
      method: init.method ?? 'GET',
      body: typeof init.body === 'string' ? init.body : undefined,
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const run = (id: number) => ({ id, html_url: `https://github.com/${REPO}/actions/runs/${id}`, status: 'in_progress', created_at: '2026-12-11T14:00:00Z' });
const noRuns = () => Response.json({ workflow_runs: [] });
const someRuns = (...runs: unknown[]) => Response.json({ workflow_runs: runs });
const dispatched = () => new Response(null, { status: 204 });

async function failure(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('expected the call to fail, and it did not');
}

describe('starting a scrape', () => {
  it('dispatches the workflow and reports the run it started', async () => {
    // Both "is anything running" lookups answer empty; the lookup after the dispatch
    // answers with the run it started. Keyed on the status, not on call order,
    // because the check now asks twice (in_progress, then queued).
    let dispatchedYet = false;
    const { fetchImpl, calls } = github((call) => {
      if (call.method === 'POST') {
        dispatchedYet = true;
        return dispatched();
      }
      return dispatchedYet ? someRuns(run(901)) : noRuns();
    });

    const outcome = await dispatchScrape({ token: TOKEN, fetchImpl });

    expect(outcome.status).toBe('accepted');
    expect(outcome.runId).toBe(901);
    expect(outcome.runUrl).toBe(`https://github.com/${REPO}/actions/runs/901`);

    const post = calls.find((call) => call.method === 'POST')!;
    expect(post.url).toBe(`https://api.github.com/repos/${REPO}/actions/workflows/scheduled_scrape.yml/dispatches`);
    // Manual dispatch always scrapes: the gate belongs to the scheduler.
    expect(JSON.parse(post.body!)).toEqual({ ref: 'main', inputs: { gated: 'false' } });
  });

  it('does not start a second run while one is going', async () => {
    const { fetchImpl, calls } = github(() => someRuns(run(900)));

    const outcome = await dispatchScrape({ token: TOKEN, fetchImpl });

    expect(outcome.status).toBe('alreadyRunning');
    expect(outcome.runUrl).toBe(`https://github.com/${REPO}/actions/runs/900`);
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('treats a queued run as one already going', async () => {
    // GitHub accepts a dispatch and leaves it queued; the old check asked only for
    // `in_progress`, so two clicks a second apart dispatched two runs.
    const { fetchImpl, calls } = github((call) => {
      if (call.method === 'POST') return dispatched();
      const url = new URL(call.url);
      return url.searchParams.get('status') === 'queued' ? someRuns(run(903)) : noRuns();
    });

    const outcome = await dispatchScrape({ token: TOKEN, fetchImpl });

    expect(outcome.status).toBe('alreadyRunning');
    expect(outcome.runId).toBe(903);
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('starts one anyway when force is asked for', async () => {
    const { fetchImpl, calls } = github((call, index) => {
      if (call.method === 'POST') return dispatched();
      return index === 0 ? someRuns(run(900)) : someRuns(run(902));
    });

    const outcome = await dispatchScrape({ token: TOKEN, force: true, fetchImpl });

    expect(outcome.status).toBe('accepted');
    expect(outcome.runId).toBe(902);
    expect(calls.some((call) => call.method === 'POST')).toBe(true);
  });

  it('refuses in plain words when the token is not set', async () => {
    const { fetchImpl, calls } = github(() => noRuns());

    const error = await failure(dispatchScrape({ token: '', fetchImpl }));

    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(503);
    expect(error.code).toBe('scrape_not_configured');
    expect(error.message).toContain('GITHUB_DISPATCH_TOKEN');
    // Nothing was even attempted against GitHub.
    expect(calls).toHaveLength(0);
  });

  it('says the token was rejected rather than pretending it worked', async () => {
    const { fetchImpl } = github(() => new Response('{}', { status: 401 }));
    const error = await failure(dispatchScrape({ token: TOKEN, fetchImpl }));
    expect(error.code).toBe('scrape_unauthorized');
    expect(error.status).toBe(502);

    const forbidden = github(() => new Response('{}', { status: 403 }));
    expect((await failure(dispatchScrape({ token: TOKEN, fetchImpl: forbidden.fetchImpl }))).code).toBe(
      'scrape_unauthorized',
    );
  });

  it('says the workflow is missing when GitHub answers 404', async () => {
    const { fetchImpl } = github(() => new Response('{}', { status: 404 }));
    const error = await failure(dispatchScrape({ token: TOKEN, fetchImpl }));
    expect(error.code).toBe('scrape_workflow_missing');
    expect(error.message).toContain('scheduled_scrape.yml');
  });

  it('reports a rejected dispatch instead of a started scrape', async () => {
    const { fetchImpl } = github((call) =>
      call.method === 'POST' ? new Response('{}', { status: 422 }) : noRuns(),
    );
    const error = await failure(dispatchScrape({ token: TOKEN, fetchImpl }));
    expect(error.code).toBe('scrape_failed');
    expect(error.message).toContain('422');
  });

  it('turns a dead network into an answer the app can show', async () => {
    const fetchImpl = (() => Promise.reject(new Error('connect ECONNREFUSED'))) as unknown as typeof fetch;
    const error = await failure(dispatchScrape({ token: TOKEN, fetchImpl }));
    expect(error.code).toBe('scrape_failed');
    expect(error.message).toContain('GitHub');
  });

  it('still reports accepted when the follow-up lookup for the run url fails', async () => {
    let dispatchedYet = false;
    const { fetchImpl } = github((call) => {
      if (call.method === 'POST') {
        dispatchedYet = true;
        return dispatched();
      }
      if (!dispatchedYet) return noRuns();
      throw new Error('rate limited');
    });
    const outcome = await dispatchScrape({ token: TOKEN, fetchImpl });
    expect(outcome.status).toBe('accepted');
    expect(outcome.runUrl).toBeNull();
  });

  it('uses the repo it is given, and the default otherwise', async () => {
    const other = github((call) => (call.method === 'POST' ? dispatched() : noRuns()));
    await dispatchScrape({ token: TOKEN, repo: 'someone/else', fetchImpl: other.fetchImpl });
    expect(other.calls[0]!.url).toContain('/repos/someone/else/');

    const standard = github((call) => (call.method === 'POST' ? dispatched() : noRuns()));
    await dispatchScrape({ token: TOKEN, fetchImpl: standard.fetchImpl });
    expect(standard.calls[0]!.url).toContain(`/repos/${REPO}/`);
  });
});
