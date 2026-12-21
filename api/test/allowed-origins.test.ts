import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { allowedOrigins, corsHeaders } from '../src/cors';
import { originVerdict } from '../src/csrf';

/**
 * One origin list, two readers.
 *
 * The site is moving to bil5azna.pages.dev, and Cloudflare cannot rename a
 * *.pages.dev subdomain - the Pages project is recreated under the new name, so for a
 * while two hosts serve the same site. Both have to be allowed at once, which means
 * both have to be in `ALLOWED_ORIGINS`, which means the CORS headers and the CSRF gate
 * have to read the same list.
 *
 * They do, and this file is what keeps it that way: it reads the value out of
 * wrangler.jsonc and drives both consumers with it. If someone later gives one of them
 * its own parsing - or hardcodes an origin in the gate - the two drift and the failure
 * is invisible until a customer cannot save a bill from one of the two hosts.
 */
// vitest runs with api/ as the working directory.
const wrangler = readFileSync(`${process.cwd()}/wrangler.jsonc`, 'utf8');

/** The ALLOWED_ORIGINS value as deployed, out of a file that carries comments. */
function deployedOrigins(): string {
  const match = /"ALLOWED_ORIGINS"\s*:\s*"([^"]*)"/.exec(wrangler);
  if (!match) throw new Error('wrangler.jsonc has no ALLOWED_ORIGINS');
  return match[1] as string;
}

const NEW_SITE = 'https://bil5azna.pages.dev';
const OLD_SITE = 'https://bills-calc-web.pages.dev';

describe('the deployed origin list', () => {
  it('allows the new Pages host and keeps the old one while it still serves', () => {
    const origins = allowedOrigins({ ALLOWED_ORIGINS: deployedOrigins() });
    expect(origins).toContain(NEW_SITE);
    expect(origins).toContain(OLD_SITE);
  });

  it('is parsed once, so CORS and the CSRF gate cannot disagree', () => {
    const env = { ALLOWED_ORIGINS: deployedOrigins() };
    const allowed = allowedOrigins(env);

    for (const origin of [NEW_SITE, OLD_SITE]) {
      // CORS: the header echoes the origin, which is what lets the browser read the
      // response at all.
      expect(corsHeaders(origin, allowed)['Access-Control-Allow-Origin']).toBe(origin);

      // The gate: a cookie-authenticated write from that origin passes.
      const write = new Request('https://api.example.com/v1/account/notifications/prefs', {
        method: 'PATCH',
        headers: { cookie: '__Host-session=abc.def.ghi', origin },
      });
      expect(originVerdict(write, allowed, 'production')).toEqual({
        checked: true,
        origin,
        problem: null,
      });
    }

    // And neither reader is a blanket yes: an origin that is not on the list is
    // refused by both, and gets no CORS header.
    const foreign = 'https://not-his-site.pages.dev';
    expect(corsHeaders(foreign, allowed)['Access-Control-Allow-Origin']).toBeUndefined();
    const fromForeign = new Request('https://api.example.com/v1/account/notifications/prefs', {
      method: 'PATCH',
      headers: { cookie: '__Host-session=abc.def.ghi', origin: foreign },
    });
    expect(originVerdict(fromForeign, allowed, 'production').problem).toBe('origin_not_allowed');
  });

  it('trims and ignores empty entries, so a trailing comma is not an outage', () => {
    // The value is a hand-edited string in a config file. A space after a comma or a
    // trailing comma must not turn an allowed origin into a refused one.
    const origins = allowedOrigins({ ALLOWED_ORIGINS: ` ${NEW_SITE} , ${OLD_SITE} ,,` });
    expect(origins).toEqual([NEW_SITE, OLD_SITE]);
  });

  it('has no baked-in origin when the variable is missing (row 55)', () => {
    // The old behaviour fell back to the GitHub Pages origin, so a deployment
    // that forgot ALLOWED_ORIGINS still trusted a host that may not be his any
    // more. An empty list now means no origin is allowed - which is why
    // wrangler.jsonc carries the real list, and why this test pins both halves:
    // no default, and the Pages origin only when it is configured.
    expect(allowedOrigins({})).toEqual([]);
    expect(allowedOrigins({ ALLOWED_ORIGINS: '' })).toEqual([]);
    expect(allowedOrigins({ ALLOWED_ORIGINS: OLD_SITE })).toEqual([OLD_SITE]);
  });
});
