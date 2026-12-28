import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import siteGrantsSql from '../sql/057_python_role_site_tables.sql?raw';
import { PGlite, isolated, migrated, type PGliteLike } from './harness';

/**
 * 057: the two site tables, and the role the site connects as.
 *
 * The failure this repairs was not a wrong number on a screen, it was a page that
 * could not load: `site_auth.py` counts failed logins from `site_login_attempts` on
 * every login attempt, and `ledger_auth.require_auth` runs that on the way to the
 * portfolio. With no grant the count raises "permission denied", the login flow
 * fails, and the portfolio fails behind it. `site_sessions` is the same failure one
 * step later, when the session row is written or read.
 *
 * So this file does not assert "the privilege exists". It connects as `bills_py` and
 * runs the statements the site runs - the attempt insert, the lockout count, the
 * session insert, the principal lookup, the touch and the revoke - and asserts each
 * one answers. Then, on a cluster of its own, it takes the grants away and asserts
 * the same statements fail, so it cannot pass on a database where nothing was fixed.
 *
 * The migrations run on an empty database, where the site tables do not exist and 057
 * correctly does nothing: that is the cold install, where the owner script
 * `scripts/sql/python_side_tables.sql` creates and grants in one step. These tests
 * create the tables as that script does, then apply 057 the way the repair does.
 */
const here = dirname(fileURLToPath(import.meta.url));
const SNIPPET = join(here, '..', 'docs', 'operations', 'apply-057-neon.sql');
const MIGRATION = join(here, '..', 'sql', '057_python_role_site_tables.sql');

const checksumOf = (path: string): string =>
  createHash('sha256').update(readFileSync(path, 'utf8'), 'utf8').digest('hex');

/** The two tables, exactly as scripts/sql/python_side_tables.sql creates them. */
const SITE_TABLES = `
create table if not exists site_sessions (
    session_id varchar(64) primary key,
    principal varchar(64) not null,
    created_at double precision not null,
    expires_at double precision not null,
    revoked_at double precision
);
create table if not exists site_login_attempts (
    attempt_id varchar(64) primary key,
    attempted_at double precision not null,
    outcome varchar(16) not null
);
`;

// The site's own statements, from site_auth.py, verbatim apart from the bind style
// (the module uses sqlalchemy `:name`, this runs the same text with `$n`).
/** site_auth.py:181, `create_session`. */
const SESSION_INSERT = `insert into site_sessions (session_id, principal, created_at, expires_at, revoked_at)
   values ($1, $2, $3, $4, null)`;
/** site_auth.py:207, `principal` - the query behind every authenticated request. */
const PRINCIPAL = `select principal, expires_at, revoked_at from site_sessions where session_id = $1`;
/** site_auth.py:243, `touch`. */
const SESSION_TOUCH = `update site_sessions set expires_at = $1 where session_id = $2`;
/** site_auth.py:260, `revoke`. */
const SESSION_REVOKE = `update site_sessions set revoked_at = $1 where session_id = $2`;
/** site_auth.py:307, the 'ok' row a successful login writes. */
const ATTEMPT_INSERT = `insert into site_login_attempts (attempt_id, attempted_at, outcome)
   values ($1, $2, 'ok')`;
/** site_auth.py:322-327, `failures_since` - the lockout counter. */
const FAILURES_SINCE = `select count(*) from site_login_attempts
  where outcome = 'fail' and attempted_at >= $1
    and attempted_at > coalesce((select max(attempted_at) from site_login_attempts
                                  where outcome <> 'fail'), 0)`;

/** The owner's step: the tables first, then 057 over them. */
async function withSiteTables(): Promise<PGliteLike> {
  const db = await migrated();
  await db.exec(SITE_TABLES);
  await db.exec(siteGrantsSql);
  return db;
}

const live = PGlite ? describe : describe.skip;

live('057 and the site tables', () => {
  it('the paste file is one transaction, with no psql-only syntax', () => {
    const text = readFileSync(SNIPPET, 'utf8');
    const lines = text.split('\n').map((line) => line.trim());
    expect(lines.filter((line) => /^begin;$/i.test(line))).toHaveLength(1);
    expect(lines.filter((line) => /^commit;$/i.test(line))).toHaveLength(1);
    expect(text.split('\n').some((line) => line.trim().startsWith('\\'))).toBe(false);
  });

  it('carries the checksum of the migration file it contains', () => {
    const text = readFileSync(SNIPPET, 'utf8');
    const recorded = (text.match(/expected constant text := '([0-9a-f]{64})'/) ?? [])[1];
    expect(recorded).toBe(checksumOf(MIGRATION));
  });

  it('a login is written and counted as bills_py, which is what the lockout reads', async () => {
    const db = await withSiteTables();
    await db.exec('set role bills_py');
    try {
      // Every attempt is written; a success is an 'ok' row, not a delete; the counter
      // only counts failures after the last success (site_auth.py, the item 47 fix).
      await db.query(`insert into site_login_attempts (attempt_id, attempted_at, outcome) values
                        ('a1', 1000, 'fail'), ('a2', 1010, 'fail')`);
      await db.query(ATTEMPT_INSERT, ['a3', 1020]);
      await db.query(`insert into site_login_attempts (attempt_id, attempted_at, outcome) values ('a4', 1030, 'fail')`);

      const rows = await db.query<{ count: number }>(FAILURES_SINCE, [900]);
      expect(Number(rows.rows[0]!.count)).toBe(1);
    } finally {
      await db.exec('reset role');
      await db.close();
    }
  });

  it('a session is created, read back by principal, touched and revoked as bills_py', async () => {
    const db = await withSiteTables();
    await db.exec('set role bills_py');
    try {
      await db.query(SESSION_INSERT, ['s1', 'owner', 1000, 2000]);

      const found = await db.query<{ principal: string; expires_at: number; revoked_at: number | null }>(
        PRINCIPAL,
        ['s1'],
      );
      // A row, not an error and not nothing: `principal()` reads exactly these three
      // columns to decide whether a request is signed in.
      expect(found.rows).toHaveLength(1);
      expect(found.rows[0]!.principal).toBe('owner');
      expect(found.rows[0]!.revoked_at).toBeNull();

      await db.query(SESSION_TOUCH, [3000, 's1']);
      const touched = await db.query<{ expires_at: number }>(PRINCIPAL, ['s1']);
      expect(Number(touched.rows[0]!.expires_at)).toBe(3000);

      await db.query(SESSION_REVOKE, [4000, 's1']);
      const revoked = await db.query<{ revoked_at: number | null }>(PRINCIPAL, ['s1']);
      expect(Number(revoked.rows[0]!.revoked_at)).toBe(4000);
    } finally {
      await db.exec('reset role');
      await db.close();
    }
  });

  it('the grant is what makes those statements work', async () => {
    // Its own cluster, because this one takes the grants away. If the statements still
    // answered without them, the tests above would prove nothing.
    const db = await isolated();
    await db.exec(SITE_TABLES);
    await db.exec(siteGrantsSql);
    await db.exec('revoke all on site_login_attempts from bills_py');
    await db.exec('revoke all on site_sessions from bills_py');
    await db.exec('set role bills_py');
    try {
      await expect(db.query(FAILURES_SINCE, [0])).rejects.toThrow(/permission denied/i);
      await expect(db.query(ATTEMPT_INSERT, ['n1', 1000])).rejects.toThrow(/permission denied/i);
      await expect(db.query(PRINCIPAL, ['s1'])).rejects.toThrow(/permission denied/i);
      await expect(db.query(SESSION_INSERT, ['s1', 'owner', 1000, 2000])).rejects.toThrow(
        /permission denied/i,
      );
      await expect(db.query(SESSION_TOUCH, [3000, 's1'])).rejects.toThrow(/permission denied/i);
    } finally {
      await db.exec('reset role');
      await db.close();
    }
  });

  it('grants nothing on a table it does not name', async () => {
    // The Worker's own sessions table. 057 names two tables and leaves every other one
    // alone, and that is the half a grant-shaped migration can get wrong.
    const db = await withSiteTables();
    await db.exec('set role bills_py');
    try {
      await expect(db.query('select id from sessions limit 1')).rejects.toThrow(
        /permission denied/i,
      );
    } finally {
      await db.exec('reset role');
      await db.close();
    }
  });
});
