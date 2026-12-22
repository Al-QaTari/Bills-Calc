import { logWorkerError } from './logging';

/** An error that carries an HTTP status and a stable machine code. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface PostgresErrorLike {
  code?: unknown;
  column?: unknown;
  constraint?: unknown;
  table?: unknown;
  message?: unknown;
}

/**
 * Turns a schema-level database failure into an answer that says what happened.
 *
 * A generic 500 is what hid the missing `id` and `fees_confirmed` on
 * `tbill_purchases`; the next mismatch should name the column instead. Postgres
 * puts the column on the error, and also inside the message, so both are read.
 */
export function mapDatabaseError(error: unknown): ApiError | null {
  const candidate = error as PostgresErrorLike | null;
  const code = typeof candidate?.code === 'string' ? candidate.code : '';
  const message = String(candidate?.message ?? '');

  if (code === '23502') {
    const fromMessage = /column "([^"]+)"/.exec(message)?.[1];
    const column = typeof candidate?.column === 'string' ? candidate.column : fromMessage;
    // ن١٦ (row 56): the column name is the schema's, not the caller's. It goes to
    // the Worker log with the error code, and the client gets a stable code and a
    // sentence it can show. The name used to travel in the response body.
    logWorkerError('database_rejected', { code, column });
    return new ApiError(500, 'db_not_null', 'خطأ في القاعدة: حقل مطلوب لم يُرسل. أبلغني بهذه الرسالة.');
  }

  if (code === '23505') {
    const fromMessage = /constraint "([^"]+)"/.exec(message)?.[1];
    const constraint = typeof candidate?.constraint === 'string' ? candidate.constraint : fromMessage;
    logWorkerError('database_rejected', { code, constraint });
    return new ApiError(409, 'db_conflict', 'تعارض في القاعدة. أعد المحاولة، وإن تكرر أبلغني بهذه الرسالة.');
  }

  return null;
}

/**
 * The extra fields an error carries, as they go on the wire.
 *
 * ن١٦ (row 56): `...err.extra` was spread beside the envelope. A field called
 * `error` wiped the whole envelope, and every other field arrived at the top level
 * of the body, where nothing defined it - a client could not tell an error field
 * from part of the answer, and the top level became a place where any value at all
 * could appear. The details now live inside `error.details` and nowhere else.
 */
export function errorDetails(err: ApiError): Record<string, unknown> {
  const details: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(err.extra ?? {})) {
    if (value === undefined) continue;
    details[key] = value;
  }
  return details;
}

export function jsonError(err: ApiError): Response {
  // أ٠٤: a 429 must say how long to wait in the header a client already reads,
  // not only inside the body. Every other error keeps the plain shape.
  const headers: Record<string, string> = {};
  const retryAfter = err.extra.retryAfter;
  if (err.status === 429 && typeof retryAfter === 'number' && Number.isFinite(retryAfter)) {
    headers['Retry-After'] = String(Math.max(1, Math.ceil(retryAfter)));
  }
  const body: Record<string, unknown> = {
    // الحقول الزيادة جوه الـenvelope، والـcode والـmessage بيفضلوا لصاحبهم.
    error: { details: errorDetails(err), code: err.code, message: err.message },
  };
  return Response.json(body, { status: err.status, headers });
}
