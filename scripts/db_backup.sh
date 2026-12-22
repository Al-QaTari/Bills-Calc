#!/usr/bin/env bash
# Encrypted PostgreSQL backup; restore and compare every user table before push.
set -euo pipefail
: "${POSTGRES_URI:?}"; : "${BACKUP_PASSPHRASE:?}"; : "${BACKUP_REPO_URL:?}"
KEEP=${KEEP:-30}; MAX_AGE_DAYS=${MAX_AGE_DAYS:-7}
PG_SERVER_BIN=${PG_SERVER_BIN:-/usr/lib/postgresql/18/bin}
case "$POSTGRES_URI" in *-pooler*) echo "FAIL use the direct (non-pooler) URL"; exit 1;; esac
[ "$(pg_dump --version | grep -oE '[0-9]+' | head -1)" -ge 17 ] || { echo "FAIL pg_dump older than 17"; exit 1; }
for tool in initdb pg_ctl; do [ -x "$PG_SERVER_BIN/$tool" ] || { echo "FAIL missing PostgreSQL verifier tool: $PG_SERVER_BIN/$tool"; exit 1; }; done
export PGOPTIONS="${PGOPTIONS:+$PGOPTIONS }-c DateStyle=ISO,YMD -c TimeZone=UTC -c bytea_output=hex -c extra_float_digits=3"
LIMIT_MB=${STORAGE_LIMIT_MB:-1000}; DOW=${DOW:-$(date -u +%u)}
SIZE_MB=$(psql "$POSTGRES_URI" -Atc "select (sum(pg_database_size(datname))/1048576)::int from pg_database" 2>/dev/null || true)
[[ "$SIZE_MB" =~ ^[0-9]+$ ]] || SIZE_MB=$(psql "$POSTGRES_URI" -Atc "select (pg_database_size(current_database())/1048576)::int" 2>/dev/null || true)
if [[ "$SIZE_MB" =~ ^[0-9]+$ ]]; then
  LEVEL=""; [ $((SIZE_MB*100)) -ge $((LIMIT_MB*70)) ] && [ "$DOW" = "7" ] && LEVEL=warn; [ $((SIZE_MB*100)) -ge $((LIMIT_MB*85)) ] && LEVEL=critical
  echo "INFO storage ${SIZE_MB} MB of ${LIMIT_MB} MB"
  if [ -n "$LEVEL" ] && [ -n "${GITHUB_OUTPUT:-}" ]; then echo "size_level=$LEVEL" >> "$GITHUB_OUTPUT"; echo "size_mb=$SIZE_MB" >> "$GITHUB_OUTPUT"; fi
  [ -n "$LEVEL" ] && echo "ALERT storage $LEVEL"
else echo "INFO storage size unavailable (skipped)"; fi
W=$(mktemp -d); DATA=""
cleanup() { if [ -n "$DATA" ] && [ -f "$DATA/postmaster.pid" ]; then "$PG_SERVER_BIN/pg_ctl" -D "$DATA" -m immediate stop >/dev/null 2>&1 || true; fi; rm -rf "$W"; }
trap cleanup EXIT
DATA="$W/pgdata"; SOCK="$W/pgsock"; VERIFY_DB=backup_verify
mkdir -p "$SOCK"; chmod 700 "$W" "$SOCK"
"$PG_SERVER_BIN/initdb" -D "$DATA" -U backup_verify --auth=trust --encoding=UTF8 --locale=C >"$W/initdb.log" 2>&1 || { echo "FAIL could not initialize the private PostgreSQL verifier"; exit 1; }
"$PG_SERVER_BIN/pg_ctl" -D "$DATA" -l "$W/postgres.log" -w -o "-k $SOCK -c listen_addresses='' -c fsync=off -c full_page_writes=off" start >/dev/null 2>&1 || { echo "FAIL private PostgreSQL verifier did not start"; exit 1; }
psql -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -U backup_verify -d postgres -c 'CREATE ROLE bills_api NOLOGIN' >/dev/null
psql -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -U backup_verify -d postgres -c 'CREATE ROLE bills_py NOLOGIN' >/dev/null
psql -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -U backup_verify -d postgres -c "CREATE DATABASE $VERIFY_DB" >/dev/null
local_psql() { psql -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -U backup_verify -d "$VERIFY_DB" "$@"; }
# The token is asked for by git, never carried in the URL (row 54): a URL with a
# token in it lands in .git/config and in every message that prints the remote.
ASKPASS="$W/askpass.sh"
printf '#!/bin/sh\nprintf "%%s" "$BACKUP_REPO_TOKEN"\n' >"$ASKPASS"
chmod 700 "$ASKPASS"
# Only an https remote takes the token user; a file:// URL (the tests, a local
# mirror) is left exactly as it is.
case "$BACKUP_REPO_URL" in
  https://*) AUTH_URL="${BACKUP_REPO_URL/https:\/\//https:\/\/x-access-token@}" ;;
  *) AUTH_URL="$BACKUP_REPO_URL" ;;
esac
GIT_ASKPASS="$ASKPASS" GIT_TERMINAL_PROMPT=0 \
  git -c credential.helper= clone -q --depth 1 "$AUTH_URL" "$W/r" 2>/dev/null \
  || { echo "FAIL cannot clone the backup repo (token or URL)"; exit 1; }
# psql -c with several statements prints nothing on client 14 (and only the last
# statement's rows on 16+), so every snapshot query is fed through stdin instead:
# same session, same transaction, and the SELECT rows come out on any client.
# Without this the manifest came back empty on a psql 14 machine and the backup
# "verified" nothing - the exact silent pass this script exists to prevent.
snapshot_psql() {
  local uri="$1" sql="$2"
  printf '%s\n' \
    "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;" \
    "SET TRANSACTION SNAPSHOT '$SNAPSHOT_ID';" \
    "$sql" \
    "ROLLBACK;" \
    | psql "$uri" -X -qAt -v ON_ERROR_STOP=1 -f -
}
cd "$W/r"
# Preserve the legacy state fingerprint, now covering both wallet bills and customers
# when the accounts table exists. Older/synthetic schemas get an explicit warning.
ledger_fp() {
  local bills accounts has_accounts
  bills=$(snapshot_psql "$POSTGRES_URI" "SELECT count(*)||'-'||coalesce(md5(string_agg(x::text,'|' ORDER BY id)),'-') FROM tbill_purchases x;")
  has_accounts=$(snapshot_psql "$POSTGRES_URI" "SELECT to_regclass('public.accounts') IS NOT NULL;")
  if [ "$has_accounts" = t ]; then
    accounts=$(snapshot_psql "$POSTGRES_URI" "SELECT count(*)||'-'||coalesce(md5(string_agg(y::text,'|' ORDER BY id)),'-') FROM public.accounts y;")
  else
    echo "WARN public.accounts is absent; account rows are not fingerprinted for this older schema" >&2
    accounts="accounts-table-missing"
  fi
  printf '%s:%s' "$bills" "$accounts"
}
SNAPSHOT_OPEN=0
coproc SNAPSHOT_SESSION { stdbuf -oL psql -X -qAt -v ON_ERROR_STOP=1 "$POSTGRES_URI"; }
SNAPSHOT_PID=$SNAPSHOT_SESSION_PID; SNAPSHOT_IN=${SNAPSHOT_SESSION[1]}; SNAPSHOT_OUT=${SNAPSHOT_SESSION[0]}
printf '%s\n' 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;' 'SELECT pg_export_snapshot();' >&"$SNAPSHOT_IN"
IFS= read -r SNAPSHOT_ID <&"$SNAPSHOT_OUT" || { echo "FAIL could not export consistent source snapshot"; exit 1; }
[[ "$SNAPSHOT_ID" =~ ^[0-9A-Fa-f-]+$ ]] || { echo "FAIL exported snapshot id is invalid"; exit 1; }
SNAPSHOT_OPEN=1
close_snapshot() { if [ "$SNAPSHOT_OPEN" = 1 ]; then printf '%s\n' 'ROLLBACK;' '\q' >&"$SNAPSHOT_IN" || true; wait "$SNAPSHOT_PID" 2>/dev/null || true; SNAPSHOT_OPEN=0; fi; }
trap 'close_snapshot; cleanup' EXIT

# Manifest each user table's exact schema signature, row count and hash of sorted row JSON.
table_manifest() {
 local mode="$1" out="$2" uri="${3:-}" ident sql count digest schema_digest; : >"$out"; local -a tables=()
 if [ "$mode" = source ]; then
  sql="SELECT format('%I.%I',n.nspname,c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','p','m') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_toast' AND n.nspname !~ '^pg_temp_' ORDER BY n.nspname COLLATE \"C\",c.relname COLLATE \"C\";"
  snapshot_psql "$uri" "$sql" >"$W/tables.txt"
 else
  local_psql -Atc "SELECT format('%I.%I',n.nspname,c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','p','m') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_toast' AND n.nspname !~ '^pg_temp_' ORDER BY n.nspname COLLATE \"C\",c.relname COLLATE \"C\"" >"$W/tables.txt"
 fi
 mapfile -t tables <"$W/tables.txt"; [ "${#tables[@]}" -gt 0 ] || { echo "FAIL no user tables to verify"; return 1; }
 for ident in "${tables[@]}"; do
  [[ "$ident" != *$'\t'* && "$ident" != *$'\n'* ]] || { echo "FAIL unsafe table identifier"; return 1; }
  sql="COPY (SELECT encode(convert_to(row_to_json(t)::text,'UTF8'),'base64') FROM ONLY $ident t ORDER BY row_to_json(t)::text COLLATE \"C\") TO STDOUT;"
  if [ "$mode" = source ]; then snapshot_psql "$uri" "$sql" >"$W/rows"; else local_psql -Atc "$sql" >"$W/rows"; fi
  count=$(wc -l <"$W/rows" | tr -d ' '); digest=$(sha256sum "$W/rows" | cut -d' ' -f1)
  sql="SELECT COALESCE(string_agg(format('%s|%s|%s|%s|%s|%s',attnum,attname,format_type(atttypid,atttypmod),attnotnull,attidentity,attgenerated),E'\\n' ORDER BY attnum),'') FROM pg_attribute WHERE attrelid='$ident'::regclass AND attnum>0 AND NOT attisdropped;"
  if [ "$mode" = source ]; then snapshot_psql "$uri" "$sql" >"$W/schema"; else local_psql -Atc "$sql" >"$W/schema"; fi
  schema_digest=$(sha256sum "$W/schema" | cut -d' ' -f1)
  [[ "$count" =~ ^[0-9]+$ && "$digest" =~ ^[0-9a-f]{64}$ && "$schema_digest" =~ ^[0-9a-f]{64}$ ]] || { echo "FAIL could not fingerprint $ident"; return 1; }
  printf '%s\t%s\t%s\t%s\n' "$ident" "$count" "$schema_digest" "$digest" >>"$out"
 done
}
verify_archive() {
 local archive="$1" label="$2" toc; [ -f "$archive" ] || return 1; rm -f "$W/check.dump"
 gpg --batch -q -d --pinentry-mode loopback --passphrase-fd 3 -o "$W/check.dump" "$archive" 3<<<"$BACKUP_PASSPHRASE" 2>"$W/gpg.err" || return 1
 toc=$(pg_restore -l "$W/check.dump" 2>/dev/null) || return 1; grep -q tbill_purchases <<<"$toc" || return 1
 psql -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -U backup_verify -d postgres -c "DROP DATABASE $VERIFY_DB" >/dev/null
 psql -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -U backup_verify -d postgres -c 'CREATE ROLE bills_api NOLOGIN' >/dev/null 2>&1 || true
 psql -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -U backup_verify -d postgres -c 'CREATE ROLE bills_py NOLOGIN' >/dev/null 2>&1 || true
 psql -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -U backup_verify -d postgres -c "CREATE DATABASE $VERIFY_DB" >/dev/null
 pg_restore --no-owner --no-acl --exit-on-error -h "$SOCK" -U backup_verify -d "$VERIFY_DB" "$W/check.dump" >"$W/restore.log" 2>&1 || { echo "INFO retained archive restore failed; replacing it"; return 1; }
 table_manifest restored "$W/restored.tsv" || return 1
 if ! cmp -s "$W/source.tsv" "$W/restored.tsv"; then echo "INFO retained archive differs from source; replacing it"; return 1; fi
 rm -f "$W/check.dump"; echo "INFO $label archive restored and every table matches source row-for-row"; return 0
}
NOW=$(date +%s); LAST=0; [ -f state.txt ] && LAST=$(sed -n 2p state.txt); [[ "$LAST" =~ ^[0-9]+$ ]] || LAST=0
AGE=$(((NOW-LAST)/86400)); LATEST=$(ls -1t backups/*.gpg 2>/dev/null | head -1 || true)
if [ -n "$LATEST" ] && [ "$AGE" -lt "$MAX_AGE_DAYS" ]; then
 table_manifest source "$W/source.tsv" "$POSTGRES_URI"
 if verify_archive "$LATEST" retained; then echo "SKIP retained backup verified against all source tables ($AGE days old)"; exit 0; fi
fi
mkdir -p backups; table_manifest source "$W/source.tsv" "$POSTGRES_URI"
F="backups/db_$(date -u +%Y%m%d_%H%M%S)_$$.dump.gpg"
pg_dump "$POSTGRES_URI" -Fc --no-owner --no-acl --snapshot="$SNAPSHOT_ID" | gpg --batch --yes --pinentry-mode loopback --symmetric --cipher-algo AES256 --passphrase-fd 3 -o "$F" 3<<<"$BACKUP_PASSPHRASE"
rm -f "$W/check.dump"; gpg --batch -q -d --pinentry-mode loopback --passphrase-fd 3 -o "$W/check.dump" "$F" 3<<<"$BACKUP_PASSPHRASE" 2>"$W/gpg.err" || { echo "FAIL backup unreadable"; exit 1; }
TOC=$(pg_restore -l "$W/check.dump") || { echo "FAIL backup unreadable"; exit 1; }; grep -q tbill_purchases <<<"$TOC" || { echo "FAIL backup has no tbill_purchases table"; exit 1; }
psql -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -U backup_verify -d postgres -c "DROP DATABASE $VERIFY_DB" >/dev/null
psql -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -U backup_verify -d postgres -c 'CREATE ROLE bills_api NOLOGIN' >/dev/null 2>&1 || true
psql -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -U backup_verify -d postgres -c 'CREATE ROLE bills_py NOLOGIN' >/dev/null 2>&1 || true
psql -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -U backup_verify -d postgres -c "CREATE DATABASE $VERIFY_DB" >/dev/null
pg_restore --no-owner --no-acl --exit-on-error -h "$SOCK" -U backup_verify -d "$VERIFY_DB" "$W/check.dump" >"$W/restore.log" 2>&1 || { echo "FAIL fresh backup could not be restored"; sed -n '1,10p' "$W/restore.log" | sed 's/^/  /'; exit 1; }
table_manifest restored "$W/restored.tsv"
if ! cmp -s "$W/source.tsv" "$W/restored.tsv"; then echo "FAIL restored backup does not match source row-for-row; nothing pushed"; diff -u "$W/source.tsv" "$W/restored.tsv" | head -40 || true; exit 1; fi
[ "$(stat -c %s "$F")" -lt 99614720 ] || { echo "FAIL backup is over 95 MB, GitHub blocks files over 100 MB. Shrink the DB first (scripts/db_maintenance.py)"; exit 1; }
H=$(ledger_fp); printf '%s\n%s\n' "$H" "$NOW" > state.txt; close_snapshot
mapfile -t OLD_BACKUPS < <(ls -1t backups/*.gpg 2>/dev/null | tail -n +$((KEEP+1))); for old in "${OLD_BACKUPS[@]}"; do rm -f "$old"; done
git add -A; git -c user.name=backup-bot -c user.email=backup@invalid commit -qm "backup $(date -u +%F)"
# The push authenticates exactly like the clone above: without GIT_ASKPASS and
# with GIT_TERMINAL_PROMPT=0 the runner has no credential and no terminal, so the
# push is rejected - and 2>/dev/null hid that rejection completely.
redact_token() { local l; while IFS= read -r l || [ -n "$l" ]; do printf '%s\n' "${l//"${BACKUP_REPO_TOKEN:-}"/[redacted]}"; done; }
GIT_ASKPASS="$ASKPASS" GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0= \
  git push -q origin HEAD 2>"$W/push.err" \
  || { echo "FAIL push to backup repo"; redact_token <"$W/push.err" | tail -n 20 | sed 's/^/  /'; exit 1; }
echo "PASS encrypted backup restored and row-matched across $(wc -l <"$W/source.tsv") tables; kept $KEEP"
