import { describe, expect, it } from 'vitest';
import { ApiError, errorDetails, jsonError } from '../src/errors';

/**
 * ن١٦: `jsonError` كان بيفرش `...err.extra` جانب الـenvelope. حقل اسمه `error`
 * في الـextra كان بيمسح الـenvelope كله، وأي حقل تاني كان بيوصل في مكان غير
 * معروف للكلاينت. دلوقتي الحقول جوه `error.details` والنسخة العلوية فاضلة
 * للتوافق، والـenvelope نفسه محمي.
 */
async function body(response: Response): Promise<Record<string, any>> {
  return (await response.json()) as Record<string, any>;
}

describe('jsonError extra fields', () => {
  it('keeps the envelope and carries extra fields inside error.details', async () => {
    const response = jsonError(
      new ApiError(429, 'rate_limited', 'طلبات كثيرة.', { retryAfter: 7 }),
    );
    const json = await body(response);
    expect(json.error.code).toBe('rate_limited');
    expect(json.error.message).toBe('طلبات كثيرة.');
    expect(json.error.details).toEqual({ retryAfter: 7 });
    // row 56: nothing is spread at the top level any more.
    expect(json.retryAfter).toBeUndefined();
    expect(response.headers.get('Retry-After')).toBe('7');
  });

  it('never lets an extra key called error wipe the envelope', async () => {
    const response = jsonError(
      new ApiError(500, 'db_conflict', 'تعارض في القاعدة.', { error: 'oops' }),
    );
    const json = await body(response);
    expect(json.error.code).toBe('db_conflict');
    expect(json.error.message).toBe('تعارض في القاعدة.');
    expect(json.error.details).toEqual({ error: 'oops' });
    // ومفيش مفتاح علوي اسمه error اتكتب فوق الـenvelope
    expect(json.error.details.error).toBe('oops');
  });

  it('never lets extra override code or message', async () => {
    const json = await body(
      jsonError(new ApiError(400, 'bad_json', 'تعذّر قراءة الطلب.', { code: 'x', message: 'y' })),
    );
    expect(json.error.code).toBe('bad_json');
    expect(json.error.message).toBe('تعذّر قراءة الطلب.');
    expect(json.error.details).toEqual({ code: 'x', message: 'y' });
  });

  it('carries every extra field inside details, and nothing at the top level', async () => {
    const extra = { column: 'fees_confirmed', constraint: 'c1', retryAfter: 3, n: 0, flag: false };
    const json = await body(jsonError(new ApiError(409, 'db_conflict', 'تعارض.', extra)));
    expect(json.error.details).toEqual(extra);
    // row 56: the top level is the envelope and only the envelope.
    expect(Object.keys(json)).toEqual(['error']);
  });

  it('drops undefined values instead of writing null over them', () => {
    expect(errorDetails(new ApiError(500, 'x', 'y', { a: undefined, b: 1 }))).toEqual({ b: 1 });
  });

  it('works with no extra at all', async () => {
    const json = await body(jsonError(new ApiError(500, 'internal', 'حدث خطأ غير متوقع.')));
    expect(json).toEqual({
      error: { details: {}, code: 'internal', message: 'حدث خطأ غير متوقع.' },
    });
  });
});
