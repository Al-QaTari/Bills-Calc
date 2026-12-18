import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * A scheduled workflow that stops cannot report that it stopped.
 *
 * `scripts/heartbeat.py` is the answer the scrape already uses: each run pings an
 * external check (healthchecks.io or anything that alarms when pings stop), so
 * silence itself becomes the alarm. The maturity alerts had no such ping, and they
 * can go quiet in ways nothing inside GitHub announces:
 *
 *   - GitHub drops scheduled runs; the script's own docstring says it happens for a
 *     day or more at a time;
 *   - in a public repository, scheduled workflows are disabled automatically after
 *     60 days without repository activity (GitHub's "Events that trigger workflows"
 *     docs). This repository is public, and the thing that keeps it "active" is the
 *     scrape committing data - so the timer only runs out when the scrape is already
 *     broken, which is exactly when the alert matters.
 *
 * The failing run is already covered by the workflow's own Telegram step. What this
 * file holds is the case with no run at all.
 */
// vitest runs with api/ as the working directory, so the workflows are one level up.
const root = `${process.cwd()}/../.github/workflows/`;

const workflow = (name: string): string => readFileSync(`${root}${name}`, 'utf8');

describe('every scheduled job pings a dead-man check', () => {
  it('keeps the scrape ping it already had', () => {
    const scrape = workflow('scheduled_scrape.yml');
    expect(scrape).toContain('python3 scripts/heartbeat.py');
    expect(scrape).toContain('DEADMAN_URL: ${{ secrets.DEADMAN_URL }}');
    // `if: always()` is the point: a failed run must ping too, or the check alarms
    // about a run that did happen.
    const step = scrape.slice(scrape.indexOf('scripts/heartbeat.py', scrape.indexOf('steps:')));
    expect(step).toContain('if: always()');
  });

  it('gives the maturity alerts their own ping', () => {
    const alerts = workflow('ledger_alerts.yml');
    // The script has to be in the sparse checkout, or the step cannot run at all.
    expect(alerts).toContain('scripts/heartbeat.py');
    expect(alerts).toContain('python3 scripts/heartbeat.py');
    expect(alerts).toContain('if: always()');
    expect(alerts).toContain('JOB_STATUS: ${{ job.status }}');
  });

  it('does not let one check stand for both schedules', () => {
    // Four runs a day and a scrape twice a week cannot share one period: a check
    // tuned for the scrape would stay green through a whole day of missing alerts.
    const alerts = workflow('ledger_alerts.yml');
    const deadmanLine = alerts
      .split('\n')
      .find((line) => line.includes('DEADMAN_URL:'));
    expect(deadmanLine).toBeDefined();
    expect(deadmanLine).toContain('secrets.LEDGER_ALERTS_DEADMAN_URL');
  });
});
