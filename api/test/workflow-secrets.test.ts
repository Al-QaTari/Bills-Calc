import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Report item 31, the half that lives in the repository: one Cloudflare token for
 * production and staging.
 *
 * `deploy-api.yml` deploys the production Worker and `api-smoke.yml`'s staging job
 * deploys `bills-calc-api-staging`, and both read the same `CLOUDFLARE_API_TOKEN`.
 * So a staging run holds the credential that can deploy over production, and one
 * leaked secret is a leak of both.
 *
 * The other half of the report's claim - "wrangler@4 floating" - is wrong: every
 * job runs `npm ci`, so `npx wrangler` resolves the version locked in
 * api/package-lock.json, and every action is pinned by commit SHA. This test holds
 * the pinning in place as well, so a later edit cannot quietly reintroduce either
 * problem.
 */
// vitest runs with api/ as the working directory, so the workflows are one level up.
const root = `${process.cwd()}/../.github/workflows/`;

function workflow(name: string): string {
  return readFileSync(`${root}${name}`, 'utf8');
}

describe('the staging workflow does not use the production credential', () => {
  it('gives the staging job its own token secret', () => {
    const smoke = workflow('api-smoke.yml');
    expect(smoke).toContain('secrets.STAGING_CLOUDFLARE_API_TOKEN');
    // The production name must not appear anywhere in the staging job: the file
    // has one job that deploys, and it is the one that used to share the token.
    const stagingJob = smoke.slice(smoke.indexOf('  staging:'));
    expect(stagingJob).not.toContain('secrets.CLOUDFLARE_API_TOKEN');
  });

  it('keeps the production token in the production workflow only', () => {
    expect(workflow('deploy-api.yml')).toContain('secrets.CLOUDFLARE_API_TOKEN');
  });

  it('keeps wrangler pinned by the lockfile and every action pinned by SHA', () => {
    for (const name of ['api-smoke.yml', 'deploy-api.yml']) {
      const text = workflow(name);
      // `npm ci` installs the locked tree, so `npx wrangler` is the locked version.
      expect(text).toContain('npm ci');
      for (const line of text.split('\n').filter((row) => row.trim().startsWith('- uses:'))) {
        expect(line).toMatch(/- uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40}\b/);
      }
    }
  });
});
