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

export function jsonError(err: ApiError): Response {
  return Response.json(
    { error: { code: err.code, message: err.message }, ...err.extra },
    { status: err.status },
  );
}
