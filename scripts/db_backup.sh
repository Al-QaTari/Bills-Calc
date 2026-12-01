#!/usr/bin/env bash
# Encrypted backup of the DB to a PRIVATE git repo. Skips if nothing important changed. Never prints secrets.
# Env: POSTGRES_URI, BACKUP_PASSPHRASE, BACKUP_REPO_URL (private repo, with token). Optional: KEEP=30 MAX_AGE_DAYS=7
set -euo pipefail
: "${POSTGRES_URI:?}"; : "${BACKUP_PASSPHRASE:?}"; : "${BACKUP_REPO_URL:?}"
KEEP=${KEEP:-30}; MAX_AGE_DAYS=${MAX_AGE_DAYS:-7}
case "$POSTGRES_URI" in *-pooler*) echo "FAIL use the direct (non-pooler) URL"; exit 1;; esac
[ "$(pg_dump --version | grep -oE '[0-9]+' | head -1)" -ge 17 ] || { echo "FAIL pg_dump older than 17"; exit 1; }
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
git clone -q --depth 1 "$BACKUP_REPO_URL" "$W/r" 2>/dev/null || { echo "FAIL cannot clone the backup repo (token or URL)"; exit 1; }
cd "$W/r"
# ledger fingerprint + row count (cheap query, no data printed)
H=$(psql "$POSTGRES_URI" -Atc "select count(*)||'-'||coalesce(md5(string_agg(x::text,'|' order by id)),'-') from tbill_purchases x")
NOW=$(date +%s); LAST=0; OLD=""
[ -f state.txt ] && { OLD=$(sed -n 1p state.txt); LAST=$(sed -n 2p state.txt); }
AGE=$(( (NOW-LAST)/86400 ))
if [ "$H" = "$OLD" ] && [ "$AGE" -lt "$MAX_AGE_DAYS" ]; then echo "SKIP nothing changed in the ledger and last backup is $AGE days old"; exit 0; fi
mkdir -p backups; F="backups/db_$(date -u +%Y%m%d_%H%M%S).dump.gpg"
pg_dump "$POSTGRES_URI" -Fc --no-owner --no-acl | gpg --batch --yes --pinentry-mode loopback --symmetric --cipher-algo AES256 --passphrase-fd 3 -o "$F" 3<<<"$BACKUP_PASSPHRASE"
# integrity: decrypt and read the table of contents
gpg --batch -d --pinentry-mode loopback --passphrase-fd 3 "$F" 3<<<"$BACKUP_PASSPHRASE" | pg_restore -l | grep -q tbill_purchases || { echo "FAIL backup file is not readable"; exit 1; }
printf '%s\n%s\n' "$H" "$NOW" > state.txt
ls -1t backups/*.gpg | tail -n +$((KEEP+1)) | xargs -r rm -f
git add -A; git -c user.name=backup-bot -c user.email=backup@invalid commit -qm "backup $(date -u +%F)"
git push -q origin HEAD 2>/dev/null || { echo "FAIL push to backup repo"; exit 1; }
echo "PASS backup saved ($(du -h "$F" | cut -f1) encrypted), kept last $KEEP"
