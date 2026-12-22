import { ApiError } from '../errors';
import { json, readJsonOptional } from '../http';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';
import { requireAdmin, requireSession } from './auth';

/**
 * Starting a full market scrape from the app.
 *
 * The Worker cannot scrape CBE itself: the scraper is Python, it lives in the
 * Bills-Calc repository, and it is the only thing allowed to write the market
 * table. So this route dispatches that workflow on GitHub and reports what
 * happened. It needs exactly one secret, a fine-grained token with Actions: write
 * on that repository alone. Without it the route refuses in plain words instead
 * of pretending something started.
 */

const WORKFLOW_FILE = 'scheduled_scrape.yml';
const DEFAULT_REPO = 'Al-QaTari/Bills-Calc';
const REF = 'main';
const API = 'https://api.github.com';
const TIMEOUT_MS = 8_000;

export interface ScrapeOutcome {
  status: 'accepted' | 'alreadyRunning';
  runId: number | null;
  runUrl: string | null;
  message: string;
}

interface RunRow {
  id: number;
  html_url: string;
  status: string;
  created_at: string;
}

function headers(token: string): Record<string, string> {
  // Row 12: an empty token must never become `Authorization: Bearer ` - a header
  // that claims a credential and carries none. Every caller is supposed to check
  // first; this is the check that cannot be forgotten, at the one place the header
  // is built.
  if (token.trim() === '') {
    throw new ApiError(
      503,
      'scrape_not_configured',
      'مفتاح GitHub غير مضبوط على الخادم بعد (GITHUB_DISPATCH_TOKEN).',
    );
  }
  return {
    authorization: `Bearer ${token.trim()}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'bills-calc-api',
  };
}

/** One GitHub call, with the failures mapped to answers the app can show. */
async function github(
  fetchImpl: typeof fetch,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  let response: Response;
  try {
    response = await fetchImpl(`${API}${path}`, {
      ...init,
      headers: { ...headers(token), ...(init.headers as Record<string, string> | undefined) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new ApiError(502, 'scrape_failed', 'تعذّر الوصول إلى GitHub. حاول بعد قليل.');
  }

  if (response.ok) return response;

  if (response.status === 401 || response.status === 403) {
    throw new ApiError(
      502,
      'scrape_unauthorized',
      'توكن GitHub مرفوض. تأكد أنه يملك صلاحية Actions: write على مستودع Bills-Calc وأنه لم ينتهِ.',
    );
  }
  if (response.status === 404) {
    throw new ApiError(
      502,
      'scrape_workflow_missing',
      'لم يُعثر على سير العمل scheduled_scrape.yml في المستودع. راجع GITHUB_REPO والتوكن.',
    );
  }
  throw new ApiError(502, 'scrape_failed', `تعذّر بدء التحديث (GitHub ${response.status}).`);
}

async function runs(
  fetchImpl: typeof fetch,
  token: string,
  repo: string,
  status: string,
): Promise<RunRow[]> {
  const response = await github(
    fetchImpl,
    token,
    `/repos/${repo}/actions/workflows/${WORKFLOW_FILE}/runs?status=${status}&per_page=1`,
  );
  const body = (await response.json()) as { workflow_runs?: RunRow[] };
  return body.workflow_runs ?? [];
}

export interface DispatchOptions {
  token: string;
  repo?: string;
  ref?: string;
  /** Dispatch even when a run is already going. */
  force?: boolean;
  fetchImpl?: typeof fetch;
}

/**
 * Accepted, already running, or a thrown ApiError. Never a silent success.
 *
 * A scrape already in flight is not dispatched twice: the workflow writes the
 * market table and two runs at once is how a table gets half-written. `force`
 * exists for the case where a run is stuck, and the app decides when to use it.
 */
export async function dispatchScrape(options: DispatchOptions): Promise<ScrapeOutcome> {
  const token = options.token.trim();
  if (token.length === 0) {
    throw new ApiError(
      503,
      'scrape_not_configured',
      'تحديث السوق غير مربوط بعد: أضف GITHUB_DISPATCH_TOKEN في إعدادات الـ Worker (توكن GitHub بصلاحية Actions: write على مستودع Bills-Calc فقط).',
    );
  }

  const repo = (options.repo ?? DEFAULT_REPO).trim();
  const ref = options.ref ?? REF;
  const fetchImpl = options.fetchImpl ?? fetch;

  if (options.force !== true) {
    // Queued counts as running. Only asking for `in_progress` missed a dispatch that
    // GitHub had accepted but not started, so two clicks seconds apart dispatched two
    // runs - and the second one scrapes the same pages again while the first is
    // still queued.
    for (const status of ['in_progress', 'queued']) {
      const current = (await runs(fetchImpl, token, repo, status))[0];
      if (current) {
        return {
          status: 'alreadyRunning',
          runId: current.id,
          runUrl: current.html_url,
          message: 'تحديث السوق قيد التنفيذ بالفعل. انتظر انتهاءه ثم حدّث.',
        };
      }
    }
  }

  await github(fetchImpl, token, `/repos/${repo}/actions/workflows/${WORKFLOW_FILE}/dispatches`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // Manual dispatch always scrapes: the workflow's gate is for the scheduler.
    body: JSON.stringify({ ref, inputs: { gated: 'false' } }),
  });

  // Best effort: the run exists now, but its URL is worth having so the app can
  // offer "watch it". A failure here must not turn a started scrape into an error.
  let started: RunRow | undefined;
  try {
    started = (await runs(fetchImpl, token, repo, 'in_progress'))[0];
  } catch {
    started = undefined;
  }

  return {
    status: 'accepted',
    runId: started?.id ?? null,
    runUrl: started?.html_url ?? null,
    message: 'تم إرسال طلب تحديث السوق. يبدأ خلال ثوانٍ ويستغرق دقائق.',
  };
}

/** POST /v1/admin/scrape: start the full scrape. Body `{"force": true}` is optional. */
export async function postScrape(
  request: Request,
  env: Env,
  ctx: RequestContext,
): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);

  // أ٠٦: read through the shared reader, not a local parse of request.text().
  // No Content-Length reaches a Worker that has a body, so the option used to
  // be dropped and every scrape ran unforced.
  const body = await readJsonOptional<{ force?: unknown }>(request);

  const outcome = await dispatchScrape({
    token: env.GITHUB_DISPATCH_TOKEN ?? '',
    repo: env.GITHUB_REPO,
    force: body.force === true,
  });

  return json({ ok: true, workflow: WORKFLOW_FILE, ...outcome });
}

