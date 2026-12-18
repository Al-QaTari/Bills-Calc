import { ApiError } from './errors';

const enc = new TextEncoder();

export async function readJson<T>(request: Request): Promise<T> {
  const type = request.headers.get('content-type') ?? '';
  if (!type.includes('application/json')) {
    throw new ApiError(400, 'bad_content_type', 'يجب أن يكون الطلب بصيغة JSON.');
  }
  const raw = await request.text();
  if (raw.length > 64 * 1024) {
    throw new ApiError(413, 'body_too_large', 'حجم الطلب أكبر من المسموح.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError(400, 'bad_json', 'تعذّر قراءة الطلب.');
  }
  // `null`, a bare string and an array all parse cleanly, and then the first
  // handler that reads a field off them throws a TypeError, which the Worker can
  // only answer as a 500. A body that is not an object is the caller's mistake,
  // and it now says so.
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ApiError(400, 'bad_json', 'تعذّر قراءة الطلب.');
  }
  return parsed as T;
}

/**
 * أ٠٦: the body reader for routes where the body is optional.
 *
 * A Worker never sees Content-Length on a Request that has a body, so a route
 * that gated on that header silently ignored `{"allDevices":true}`,
 * `{"ttlHours":168}` and `{"force":true}`. This reads the body itself: empty
 * means no options, anything else goes through the same rules as readJson.
 */
export async function readJsonOptional<T extends object>(request: Request): Promise<Partial<T>> {
  const raw = await request.text();
  if (raw.trim().length === 0) return {};
  if (raw.length > 64 * 1024) {
    throw new ApiError(413, 'body_too_large', 'حجم الطلب أكبر من المسموح.');
  }
  const type = request.headers.get('content-type') ?? '';
  if (!type.includes('application/json')) {
    throw new ApiError(400, 'bad_content_type', 'يجب أن يكون الطلب بصيغة JSON.');
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Partial<T>) : {};
  } catch {
    throw new ApiError(400, 'bad_json', 'تعذّر قراءة الطلب.');
  }
}

export function json(body: unknown, init: ResponseInit = {}): Response {
  return Response.json(body, init);
}

export function utf8(value: string): Uint8Array {
  return enc.encode(value);
}
