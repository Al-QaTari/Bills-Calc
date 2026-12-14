#!/usr/bin/env bash
# restore_drill.sh - prove one Bills-Calc backup archive can actually be restored.
#
#   ./restore_drill.sh --archive backups/db_YYYYMMDD_HHMMSS.dump.gpg --state state.txt
#
# What it enforces:
#   * PostgreSQL 18 only, server and client, or it refuses to run
#   * the archive is named explicitly; nothing is chosen by modification time
#   * the scratch cluster listens on a unix socket only, so nothing goes over the network
#   * POSTGRES_URI must not be set: no production credentials in scope
#   * the decrypted dump lives in a private temp dir and is deleted on exit, success or failure
#   * the ledger fingerprint is compared with the state file saved next to that dump,
#     never with the live database
# Output: one line per step, table names with row counts, and a final RESULT line.
# Nothing else is printed: no passphrase, no row contents, no raw server logs.

set -uo pipefail

ARCHIVE=""
STATE=""
PG18BIN="${PG18BIN:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --archive) ARCHIVE="${2:-}"; shift 2 ;;
    --state)   STATE="${2:-}";   shift 2 ;;
    --pg-bin)  PG18BIN="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) printf 'unknown option: %s\n' "$1"; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
die() { say "RESULT: FAIL $*"; exit 1; }

# --- inputs -----------------------------------------------------------------
[ -n "$ARCHIVE" ] || die "no --archive given; the dump must be named explicitly"
[ -f "$ARCHIVE" ] || die "archive not found: $ARCHIVE"
[ -n "$STATE" ] || die "no --state given; pass the state.txt saved with that dump"
[ -f "$STATE" ] || die "state file not found: $STATE"
if [ -n "${POSTGRES_URI:-}" ]; then
  die "POSTGRES_URI is set in this shell; unset it first, this drill must not see production credentials"
fi

# --- tooling gate -----------------------------------------------------------
if [ -z "$PG18BIN" ]; then
  PG18BIN="$(dirname "$(command -v psql 2>/dev/null || printf '/nonexistent/psql')")"
fi
for t in psql pg_restore initdb pg_ctl; do
  [ -x "$PG18BIN/$t" ] || die "missing $t in $PG18BIN; install PostgreSQL 18 tools or pass --pg-bin"
done
CLIENT_MAJOR="$("$PG18BIN/psql" --version | grep -oE '[0-9]+' | head -1)"
RESTORE_MAJOR="$("$PG18BIN/pg_restore" --version | grep -oE '[0-9]+' | head -1)"
[ "$CLIENT_MAJOR" = 18 ] || die "psql is major $CLIENT_MAJOR, this drill needs 18"
[ "$RESTORE_MAJOR" = 18 ] || die "pg_restore is major $RESTORE_MAJOR, this drill needs 18"

# --- archive identity (pinned, not discovered) ------------------------------
say "step 0: archive $ARCHIVE"
say "        bytes: $(stat -c %s "$ARCHIVE")"
say "        sha256: $(sha256sum "$ARCHIVE" | cut -d' ' -f1)"
say "        state: $(sed -n 1p "$STATE") / $(sed -n 2p "$STATE")"
say "        tooling: psql $CLIENT_MAJOR, pg_restore $RESTORE_MAJOR"

# --- scratch workspace ------------------------------------------------------
W="$(mktemp -d "${TMPDIR:-/tmp}/drill.XXXXXX")"
chmod 700 "$W"
DATA="$W/data"
SOCK="$W/sock"
LOG="$W/server.log"
PLAIN="$W/restored.dump"

cleanup() {
  if [ -f "$DATA/postmaster.pid" ]; then
    "$PG18BIN/pg_ctl" -D "$DATA" -m immediate stop >/dev/null 2>&1
  fi
  rm -f "$PLAIN"
  rm -rf "$W"
  say "cleanup: decrypted dump and scratch cluster removed"
}
trap cleanup EXIT INT TERM

mkdir -p "$SOCK"
"$PG18BIN/initdb" -D "$DATA" -U drill --auth=trust --encoding=UTF8 --locale=C \
  >"$W/initdb.out" 2>&1 || die "initdb failed: $(tail -1 "$W/initdb.out" 2>/dev/null)"

"$PG18BIN/pg_ctl" -D "$DATA" -l "$LOG" -w \
  -o "-k $SOCK -c listen_addresses='' -c fsync=off -c full_page_writes=off" \
  start >/dev/null 2>&1 || die "scratch server did not start: $(tail -1 "$LOG" 2>/dev/null)"

SERVER_VERSION="$("$PG18BIN/psql" -h "$SOCK" -U drill -d postgres -Atc 'show server_version')"
case "$SERVER_VERSION" in
  18.*) ;;
  *) die "scratch server is $SERVER_VERSION, this drill needs 18" ;;
esac
say "step 1: scratch PostgreSQL $SERVER_VERSION on a unix socket, no TCP listener"

# --- decrypt (passphrase typed, never echoed, never stored) ------------------
printf 'passphrase: ' >&2
IFS= read -rs PASS || true
printf '\n' >&2
[ -n "${PASS:-}" ] || die "no passphrase entered"
gpg --batch -q --pinentry-mode loopback --passphrase-fd 3 -o "$PLAIN" "$ARCHIVE" \
  3<<<"$PASS" 2>"$W/gpg.err" || die "decrypt failed: $(tail -1 "$W/gpg.err" 2>/dev/null)"
unset PASS
chmod 600 "$PLAIN"
say "step 2: decrypted $(stat -c %s "$PLAIN") bytes, archive header $(head -c 5 "$PLAIN" 2>/dev/null | tr -d '\0')"
TOC="$("$PG18BIN/pg_restore" -l "$PLAIN" 2>/dev/null)"
NTAB="$(printf '%s\n' "$TOC" | grep -c ' TABLE DATA ')"
NEXT="$(printf '%s\n' "$TOC" | grep ' EXTENSION ' | awk '{print $NF}' | paste -sd, -)"
say "        archive holds $NTAB tables with data${NEXT:+, extensions: $NEXT}"

# --- restore ----------------------------------------------------------------
# The dump holds row-level-security policies written "to bills_api" (api/sql/004).
# A scratch cluster has no such role and pg_restore would stop on the first one,
# so the drill creates it, without a login, before restoring.
"$PG18BIN/psql" -h "$SOCK" -U drill -d postgres -qc 'create role bills_api nologin' \
  || die "could not create the bills_api role in the scratch cluster"
"$PG18BIN/psql" -h "$SOCK" -U drill -d postgres -qc 'create database restored' \
  || die "could not create the scratch database"
"$PG18BIN/pg_restore" --no-owner --no-acl --exit-on-error \
  -h "$SOCK" -U drill -d restored "$PLAIN" >"$W/restore.log" 2>&1 \
  || die "pg_restore failed: $(grep -m1 -i error "$W/restore.log" 2>/dev/null | cut -c1-160)"
say "step 3: pg_restore finished with no errors"

# --- what came back ---------------------------------------------------------
TABLES="$("$PG18BIN/psql" -h "$SOCK" -U drill -d restored -Atc \
  'select relname from pg_stat_user_tables order by 1')"
[ -n "$TABLES" ] || die "the restored database has no tables"
say "step 4: tables and row counts in the restored copy"
for t in $TABLES; do
  n="$("$PG18BIN/psql" -h "$SOCK" -U drill -d restored -Atc "select count(*) from \"$t\"")"
  say "        $t: $n"
done

# Backups with account-aware schema must restore both auth tables and every
# session must still refer to a restored account. No credential values printed.
for table in accounts sessions; do
  if printf '%s\n' "$TOC" | grep -Eq " TABLE DATA public $table "; then
    "$PG18BIN/psql" -h "$SOCK" -U drill -d restored -Atc "select count(*) from public.$table" \
      | grep -Eq '^[0-9]+$' || die "$table did not restore"
  else
    die "$table is missing from this backup archive"
  fi
done
"$PG18BIN/psql" -h "$SOCK" -U drill -d restored -Atc \
  'select count(*) from public.sessions s left join public.accounts a on a.id=s.account_id where a.id is null' \
  | grep -qx 0 || die 'restored sessions contain missing accounts'
say 'step 4b: account and session tables restored; no orphan sessions'

# --- ledger fingerprint against the snapshot metadata ----------------------
RESTORED="$("$PG18BIN/psql" -h "$SOCK" -U drill -d restored -Atc \
  "select count(*)||'-'||coalesce(md5(string_agg(x::text,'|' order by id)),'-') from tbill_purchases x" 2>/dev/null)" \
  || die "tbill_purchases is missing from the restored copy"
RECORDED="$(sed -n 1p "$STATE" | tr -d '\r')"
if [ "$RESTORED" = "$RECORDED" ]; then
  say "step 5: ledger rows restored: ${RESTORED%%-*}, fingerprint matches the state file saved with this dump"
else
  say "step 5: ledger rows restored: ${RESTORED%%-*}, fingerprint does NOT match the state file saved with this dump"
  die "restored ledger does not match the snapshot metadata"
fi

say "RESULT: PASS"
