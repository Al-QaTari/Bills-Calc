import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * «مسح الكل» deletes rows from `notifications`, and production answered
 * `permission denied for table notifications` - a 500 the customer saw as
 * «الخادم واجه خطأ داخليًا». The grant in 002 was select/insert/update only,
 * and the pglite tests cannot catch a missing grant: they run as the table's
 * owner, who has every privilege whatever the grants say.
 *
 * So this reads the two places that decide it: the migrations, for the grant the
 * route needs, and the checked-in catalogue, which is generated from a migrated
 * database and is what the drift job compares against.
 */
const here = dirname(fileURLToPath(import.meta.url));
const sqlDir = join(here, '..', 'sql');
const catalogue = JSON.parse(readFileSync(join(here, '..', 'schema.catalogue.json'), 'utf8')) as {
  grants: { role: string; table: string; privilege: string }[];
};

describe('the delete the clear route needs', () => {
  it('some migration grants bills_api delete on notifications', () => {
    const granted = readdirSync(sqlDir)
      .filter((f) => f.endsWith('.sql'))
      .some((f) => {
        const text = readFileSync(join(sqlDir, f), 'utf8');
        return /grant[^;]*\bdelete\b[^;]*\bon\s+notifications\s+to\s+bills_api\b/i.test(text)
          || /grant\s+delete\s+on\s+notifications\s+to\s+bills_api\b/i.test(text);
      });
    expect(granted, 'no migration grants delete on notifications to bills_api').toBe(true);
  });

  it('and the catalogue records it', () => {
    expect(catalogue.grants).toContainEqual({
      role: 'bills_api',
      table: 'notifications',
      privilege: 'DELETE',
    });
  });
});
