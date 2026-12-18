import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Report item B-44 / B-69 (D-25): the ledger's maturity alerts were scheduled in
 * UTC while the scrape next to them was scheduled on the Cairo clock.
 *
 * GitHub runs `cron` in UTC unless the schedule entry declares a `timezone`, and
 * `ledger_alerts.yml` declared none: `17 5,9,13,17 * * *` is 07:17, 11:17, 15:17 and
 * 19:17 in Cairo only while Egypt is on EET (UTC+2). Egypt puts its clocks forward
 * again, and for the summer half of the year the same cron lands at 08:17, 12:17,
 * 16:17 and 20:17 Cairo - every maturity alert an hour late, including the one that
 * says "this bill matures today".
 *
 * `scheduled_scrape.yml` already shows the fix: the schedule entry takes an IANA
 * timezone and GitHub handles DST, so the hours are written on the clock the person
 * reading them thinks in. The rule this file enforces is the one that stops it coming
 * back: every `cron` in this repository declares a timezone, even when that timezone
 * is UTC, so a schedule never depends on an implicit default nobody wrote down.
 */
// vitest runs with api/ as the working directory, so the workflows are one level up.
const root = `${process.cwd()}/../.github/workflows/`;

interface CronEntry {
  file: string;
  line: number;
  cron: string;
  timezone: string | null;
}

/** Every `- cron:` line in every workflow, with the timezone that follows it. */
function cronEntries(): CronEntry[] {
  const entries: CronEntry[] = [];
  for (const name of readdirSync(root).filter((file) => file.endsWith('.yml')).sort()) {
    const lines = readFileSync(`${root}${name}`, 'utf8').split('\n');
    lines.forEach((line, index) => {
      const cron = /^\s*-\s*cron:\s*'([^']+)'\s*$/.exec(line);
      if (!cron) return;
      // The timezone belongs to the same list item, so it is the next line that
      // carries a key at the same indentation.
      const indent = line.match(/^\s*/)?.[0]?.length ?? 0;
      let timezone: string | null = null;
      for (let next = index + 1; next < lines.length; next += 1) {
        const candidate = lines[next] as string;
        if (candidate.trim() === '') continue;
        const nextIndent = candidate.match(/^\s*/)?.[0]?.length ?? 0;
        if (nextIndent < indent) break;
        const match = /^\s*timezone:\s*'([^']+)'\s*$/.exec(candidate);
        if (match) {
          timezone = match[1] as string;
          break;
        }
        // Another `- cron:` at the same level means this item ended without one.
        if (nextIndent === indent && candidate.trim().startsWith('- ')) break;
      }
      entries.push({ file: name, line: index + 1, cron: cron[1] as string, timezone });
    });
  }
  return entries;
}

describe('every scheduled workflow declares its timezone', () => {
  it('finds the schedules at all, so a silent empty pass is impossible', () => {
    const entries = cronEntries();
    expect(entries.length).toBeGreaterThanOrEqual(4);
    expect(entries.map((entry) => entry.file)).toContain('ledger_alerts.yml');
  });

  it('never leaves a cron on the implicit UTC default', () => {
    const missing = cronEntries()
      .filter((entry) => entry.timezone === null)
      .map((entry) => `${entry.file}:${entry.line} ${entry.cron}`);
    expect(missing).toEqual([]);
  });

  it('runs the maturity alerts on the Cairo clock, at the hours it says', () => {
    const alerts = cronEntries().filter((entry) => entry.file === 'ledger_alerts.yml');
    expect(alerts).toHaveLength(1);
    const entry = alerts[0]!;
    expect(entry.timezone).toBe('Africa/Cairo');
    // 07:17, 11:17, 15:17, 19:17 Cairo: morning to early evening, never inside the
    // hour a DST spring-forward would skip.
    const [, hours] = entry.cron.split(' ') as [string, string];
    expect(hours).toBe('7,11,15,19');
    expect(entry.cron.startsWith('17 ')).toBe(true);
  });

  it('keeps the backup where it is, but says so', () => {
    // Not a behaviour change: the backup already ran at 01:30 UTC. Declaring it makes
    // the choice visible instead of implied, and it is the one job where moving the
    // hour would be a change nobody asked for.
    const backup = cronEntries().filter((entry) => entry.file === 'db_backup.yml');
    expect(backup).toHaveLength(1);
    expect(backup[0]!.timezone).toBe('UTC');
    expect(backup[0]!.cron).toBe('30 1 * * *');
  });
});
