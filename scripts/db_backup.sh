#!/usr/bin/env bash
# Encrypted backup of the DB to a PRIVATE git repo. Skips if nothing important changed. Never prints secrets.
# Env: POSTGRES_URI, BACKUP_PASSPHRASE, BACKUP_REPO_URL (private repo, with token). Optional: KEEP=30 MAX_AGE_DAYS=7
set -euo pipefail
: "${POSTGRES_URI:?}"; : "${BACKUP_PASSPHRASE:?}"; : "${BACKUP_REPO_URL:?}"
KEEP=${KEEP:-30}; MAX_AGE_DAYS=${MAX_AGE_DAYS:-7}
case "$POSTGRES_URI" in *-pooler*) echo "FAIL use the direct (non-pooler) URL"; exit 1;; esac
[ "$(pg_dump --version | grep -oE '[0-9]+' | head -1)" -ge 17 ] || { echo "FAIL pg_dump older than 17"; exit 1; }
# storage alert (Neon free = 1000 MB per project): warn at 70%, critical at 85%. Never blocks the backup.
LIMIT_MB=${STORAGE_LIMIT_MB:-1000}; DOW=${DOW:-$(date -u +%u)}
# Neon counts every database on the branch (its own docs query is sum(pg_database_size(datname))), so use that;
# if the sum query fails, fall back to the current database only. Neither can stop the backup.
SIZE_MB=$(psql "$POSTGRES_URI" -Atc "select (sum(pg_database_size(datname))/1048576)::int from pg_database" 2>/dev/null || true)
[[ "$SIZE_MB" =~ ^[0-9]+$ ]] || SIZE_MB=$(psql "$POSTGRES_URI" -Atc "select (pg_database_size(current_database())/1048576)::int" 2>/dev/null || true)
if [[ "$SIZE_MB" =~ ^[0-9]+$ ]]; then
  LEVEL=""
  [ $((SIZE_MB*100)) -ge $((LIMIT_MB*70)) ] && [ "$DOW" = "7" ] && LEVEL=warn   # warning: once a week (Sunday)
  [ $((SIZE_MB*100)) -ge $((LIMIT_MB*85)) ] && LEVEL=critical                    # critical: every day
  echo "INFO storage ${SIZE_MB} MB of ${LIMIT_MB} MB"
  if [ -n "$LEVEL" ] && [ -n "${GITHUB_OUTPUT:-}" ]; then echo "size_level=$LEVEL" >> "$GITHUB_OUTPUT"; echo "size_mb=$SIZE_MB" >> "$GITHUB_OUTPUT"; fi
  [ -n "$LEVEL" ] && echo "ALERT storage $LEVEL"
else
  echo "INFO storage size unavailable (skipped)"
fi
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
git clone -q --depth 1 "$BACKUP_REPO_URL" "$W/r" 2>/dev/null || { echo "FAIL cannot clone the backup repo (token or URL)"; exit 1; }
cd "$W/r"
# ledger fingerprint + row count (cheap query, no data printed)
# البصمة بتغطي جدولين: أذون المحفظة، وحسابات العملاء. قبل كده كانت tbill_purchases
# بس، فتغيير في accounts (عميل جديد أو اشتراك أو إيقاف) ما كانش بيعمل نسخة، وممكن
# يستنى لحد MAX_AGE_DAYS. أي تغيير في الاتنين = نسخة.
ledger_fp() { psql "$POSTGRES_URI" -Atc "select (select count(*)||'-'||coalesce(md5(string_agg(x::text,'|' order by id)),'-') from tbill_purchases x) || ':' || (select count(*)||'-'||coalesce(md5(string_agg(y::text,'|' order by id)),'-') from accounts y)"; }
H=$(ledger_fp)
NOW=$(date +%s); LAST=0; OLD=""
[ -f state.txt ] && { OLD=$(sed -n 1p state.txt); LAST=$(sed -n 2p state.txt); }
AGE=$(( (NOW-LAST)/86400 ))
if [ "$H" = "$OLD" ] && [ "$AGE" -lt "$MAX_AGE_DAYS" ]; then echo "SKIP nothing changed in the ledger or the accounts and last backup is $AGE days old"; exit 0; fi
mkdir -p backups
# البصمة لازم توصف اللي جوه الملف: لو الدفتر اتغير وهو بيتاخد، بصمة ما قبل النسخ
# بتوصف حالة تانية، وrestore_drill بيبلّغ FAIL كذاب. بناخد البصمة تاني بعد النسخ،
# ولو اختلفت بنعيد النسخ (٣ محاولات) بدل ما نكتب state.txt مش مطابق للـ dump.
attempt=0
while :; do
  attempt=$((attempt+1))
  F="backups/db_$(date -u +%Y%m%d_%H%M%S).dump.gpg"
  pg_dump "$POSTGRES_URI" -Fc --no-owner --no-acl | gpg --batch --yes --pinentry-mode loopback --symmetric --cipher-algo AES256 --passphrase-fd 3 -o "$F" 3<<<"$BACKUP_PASSPHRASE"
  H2=$(ledger_fp)
  if [ "$H" = "$H2" ]; then H=$H2; break; fi
  rm -f "$F"
  if [ "$attempt" -ge 3 ]; then echo "FAIL the ledger kept changing while the dump was being taken; nothing was saved, run it again"; exit 1; fi
  echo "INFO ledger changed while the dump was being taken; taking it again (attempt $((attempt+1)))"
  H=$H2
done
# integrity: decrypt to a temp file and read its table of contents
# (piping into pg_restore -l breaks: it stops reading early and gpg then fails under pipefail once the dump is bigger than the pipe buffer)
gpg --batch -q -d --pinentry-mode loopback --passphrase-fd 3 -o "$W/check.dump" "$F" 3<<<"$BACKUP_PASSPHRASE" || { echo "FAIL backup file is not readable"; exit 1; }
TOC=$(pg_restore -l "$W/check.dump") || { echo "FAIL backup file is not readable"; exit 1; }
grep -q tbill_purchases <<<"$TOC" || { echo "FAIL backup has no tbill_purchases table"; exit 1; }
rm -f "$W/check.dump"
# GitHub blocks any single file over 100 MiB: fail early with a clear reason (nothing is pushed)
[ "$(stat -c %s "$F")" -lt 99614720 ] || { echo "FAIL backup is over 95 MB, GitHub blocks files over 100 MB. Shrink the DB first (scripts/db_maintenance.py)"; exit 1; }
printf '%s\n%s\n' "$H" "$NOW" > state.txt
ls -1t backups/*.gpg | tail -n +$((KEEP+1)) | xargs -r rm -f
git add -A; git -c user.name=backup-bot -c user.email=backup@invalid commit -qm "backup $(date -u +%F)"
git push -q origin HEAD 2>/dev/null || { echo "FAIL push to backup repo"; exit 1; }
echo "PASS backup saved ($(du -h "$F" | cut -f1) encrypted), kept last $KEEP"
