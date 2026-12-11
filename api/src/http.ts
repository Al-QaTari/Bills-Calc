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
  try {
    return JSON.parse(raw) as T;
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
