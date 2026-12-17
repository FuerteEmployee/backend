#!/usr/bin/env bash
# Daily database backup, run by cron on the server. See daily_backup.cjs.
#
#   crontab: 0 20 * * *  /home/ubuntu/backup-job/daily_backup.sh   (01:30 IST)
#
# Reads MONGO_URI from ENV_FILE (never printed), writes
# BACKUP_ROOT/prod-db-YYYYMMDD-HHMMSS.tar (gzipped files inside), keeps the
# newest KEEP_DAYS backups, and appends one line per run to backup.log.
set -uo pipefail
umask 077   # backups hold personal data: owner-only files

JOB_DIR="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="${ENV_FILE:-$HOME/backend-v2/.env}"
BACKUP_ROOT="${BACKUP_ROOT:-$HOME/backups/daily}"
KEEP_DAYS="${KEEP_DAYS:-30}"
export BACKUP_NODE_MODULES="${BACKUP_NODE_MODULES:-$HOME/backend-v2/node_modules}"
LOG="$JOB_DIR/backup.log"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
NAME="prod-db-$STAMP"

log() { echo "$(date -u +%FT%TZ) $*" >> "$LOG"; }

mkdir -p "$BACKUP_ROOT"
# One run at a time.
exec 9>"$JOB_DIR/.lock"
if ! flock -n 9; then log "SKIP another backup is still running"; exit 0; fi

URI="$(grep -E '^MONGO_URI=' "$ENV_FILE" | head -1 | cut -d= -f2-)"
if [ -z "$URI" ]; then log "FAIL no MONGO_URI in $ENV_FILE"; exit 1; fi

OUT="$BACKUP_ROOT/$NAME"
RESULT="$(BACKUP_MONGO_URI="$URI" BACKUP_OUT="$OUT" nice -n 10 node "$JOB_DIR/daily_backup.cjs" 2>&1)"
CODE=$?
unset URI
if [ $CODE -ne 0 ]; then
    log "FAIL $NAME $RESULT"
    rm -rf "$OUT"
    exit 1
fi

# One file per day; the .gz files inside are already compressed.
if tar -cf "$OUT.tar" -C "$BACKUP_ROOT" "$NAME" && rm -rf "$OUT"; then
    SIZE="$(du -h "$OUT.tar" | cut -f1)"
    SUM="$(sha256sum "$OUT.tar" | cut -c1-16)"
    log "OK $NAME.tar $SIZE sha256:$SUM $RESULT"
else
    log "FAIL $NAME could not pack"
    exit 1
fi

# Keep the newest KEEP_DAYS backups; never delete the one just made.
ls -1t "$BACKUP_ROOT"/prod-db-*.tar 2>/dev/null | tail -n +$((KEEP_DAYS + 1)) | while read -r old; do
    rm -f "$old" && log "REMOVED $(basename "$old")"
done
