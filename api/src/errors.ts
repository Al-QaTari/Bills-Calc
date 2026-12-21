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
    return new ApiError(
      500,
      'db_not_null',
      `خطأ في القاعدة: العمود ${column ?? 'غير معروف'} مطلوب ولم يُرسل. أبلغني بهذه الرسالة.`,
      { column: column ?? null },
    );
  }

  if (code === '23505') {
    const fromMessage = /constraint "([^"]+)"/.exec(message)?.[1];
    const constraint = typeof candidate?.constraint === 'string' ? candidate.constraint : fromMessage;
    return new ApiError(
      409,
      'db_conflict',
      `تعارض في القاعدة (${constraint ?? 'قيد فريد'}). أعد المحاولة، وإن تكرر أبلغني بهذه الرسالة.`,
      { constraint: constraint ?? null },
    );
  }

  return null;
}

/** Keys that belong to the envelope itself and can never be replaced by extra. */
const RESERVED_EXTRA_KEYS = new Set(['error', 'code', 'message']);

/**
 * The extra fields an error carries, as they go on the wire.
 *
 * ن١٦: `...err.extra` كان بيتفرش جانب الـenvelope، فحقل اسمه `error` كان بيمسح
 * الـenvelope كله (الكلاينت يبقى مش شايف لا `code` ولا `message`)، وأي حقل تاني
 * كان بيوصل في مكان مش معروف للكلاينت. الحقول بقت جوه `error.details` كمان،
 * والنسخة القديمة على المستوى الأعلى فاضلة لحد ما كل الكلاينتات تقرا الجديدة.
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
  const details = errorDetails(err);
  const body: Record<string, unknown> = {
    // الحقول الزيادة جوه الـenvelope، والـcode والـmessage بيفضلوا لصاحبهم.
    error: { details, code: err.code, message: err.message },
  };
  for (const [key, value] of Object.entries(details)) {
    if (RESERVED_EXTRA_KEYS.has(key)) continue;
    body[key] = value;
  }
  return Response.json(body, { status: err.status, headers });
}
