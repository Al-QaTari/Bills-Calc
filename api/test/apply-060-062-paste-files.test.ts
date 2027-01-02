import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 060 to 066 ship a paste file for the Neon SQL Editor, the way every migration
 * since 050 has.
 *
 * They did not: 060 and 061 were written and deployed without one, so the only way
 * to apply them was to know they existed. The drift job checks the objects now, and
 * these files are what a person actually pastes, so the two have to agree.
 *
 * The rules are the ones 058 and 059 already follow: one transaction, no psql-only
 * syntax, and the ledger row carries the SHA-256 of the migration's own bytes so a
 * file that was edited after it ran is caught instead of silently re-applied.
 */
const here = dirname(fileURLToPath(import.meta.url));
const OPERATIONS = join(here, '..', 'docs', 'operations');
const SQL = join(here, '..', 'sql');

const PAIRS: [string, string][] = [
  ['060', '060_phone_alert_test.sql'],
  ['061', '061_grant_delete_notifications.sql'],
  ['062', '062_account_state_before_block.sql'],
  ['063', '063_fee_settings_purchase_rate.sql'],
  ['064', '064_fee_settings_2026_12_29_correction.sql'],
  ['065', '065_notification_event_date.sql'],
  ['066', '066_account_state_before_suspend.sql'],
  ['068', '068_fee_settings_rate_correction.sql'],
];

const checksumOf = (path: string): string =>
  createHash('sha256').update(readFileSync(path, 'utf8'), 'utf8').digest('hex');

describe('the paste files for 060 to 066', () => {
  for (const [number, file] of PAIRS) {
    it(`${number}: one transaction, no psql-only syntax, and the right checksum`, () => {
      const snippet = join(OPERATIONS, `apply-${number}-neon.sql`);
      expect(existsSync(snippet), `apply-${number}-neon.sql is missing`).toBe(true);
      const text = readFileSync(snippet, 'utf8');
      const lines = text.split('\n').map((line) => line.trim());
      expect(lines.filter((line) => /^begin;$/i.test(line))).toHaveLength(1);
      expect(lines.filter((line) => /^commit;$/i.test(line))).toHaveLength(1);
      expect(text.split('\n').some((line) => line.trim().startsWith('\\'))).toBe(false);

      const recorded = (text.match(/expected constant text := '([0-9a-f]{64})'/) ?? [])[1];
      expect(recorded, 'the paste file carries no checksum').toBe(checksumOf(join(SQL, file)));
      // The ledger row names the file it belongs to, not another one.
      expect(text).toContain(`where version = '${file}'`);
      expect(text).toContain(`values ('${file}', expected)`);
    });

    it(`${number}: the drift job checks the object it creates`, () => {
      const workflow = readFileSync(
        join(here, '..', '..', '.github', 'workflows', 'schema-drift.yml'),
        'utf8',
      );
      const markers: Record<string, string> = {
        '060': "'060 phone_alert_test_ok_at on accounts'",
        '061': "'061 bills_api can delete notifications'",
        '062': "'062 state_before_block on accounts'",
        '063': "'063 a 2026-12-29 fee row exists'",
        '064': "'064 the 2026-12-29 row is corrected in place, not only inserted'",
        '065': "'065 write_notification(uuid,text,text,text,text,timestamptz)'",
        '066': "'066 state_before_suspend on accounts'",
        '068': "'068 the 2026-12-29 row carries 2.5 per 100,000'",
      };
      expect(workflow).toContain(markers[number]!);
    });
  }
});
