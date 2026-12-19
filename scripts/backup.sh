#!/usr/bin/env bash
# Nightly backup: one dump per database, so one shop can be restored without
# touching another, and the photos. Runs from root's crontab. MariaDB lets root
# in over the local socket, so no password is read or passed here.
#
# It is built in a .part folder and renamed at the end. A folder without .part
# is a whole backup, and old ones are only deleted after a new one is finished.
#
# This is on the same disk as the app. It covers a mistake, not a lost server.
set -euo pipefail
umask 077

ENV_FILE=${ENV_FILE:-/srv/easyshop/.env}
DEST=${BACKUP_DIR:-/srv/backups}
KEEP=${BACKUP_KEEP:-14}
MYSQL=${MYSQL:-mysql}
MYSQLDUMP=${MYSQLDUMP:-mysqldump}

say() { echo "$(date '+%F %T') $*"; }
trap 'say "BACKUP FAILED on line $LINENO. Older backups were kept."' ERR

# One value out of .env. Not `source`: a value with a space or a < breaks that.
setting() { sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -1 | tr -d '\r' | sed "s/^[\"']//; s/[\"'][[:space:]]*\$//"; }

[ -r "$ENV_FILE" ] || { say "BACKUP FAILED: cannot read $ENV_FILE"; exit 1; }
MASTER=$(setting MASTER_DB); MASTER=${MASTER:-easyshop_master}
STORAGE=$(setting STORAGE_DIR); STORAGE=${STORAGE:-$(dirname "$ENV_FILE")/storage}

mkdir -p "$DEST"
exec 9> "$DEST/.lock"
if command -v flock > /dev/null; then flock -n 9 || { say "A backup is already running."; exit 1; }; fi

NAME=$(date +%F-%H%M%S)
WORK="$DEST/$NAME.part"
LAST=$(find "$DEST" -mindepth 1 -maxdepth 1 -type d -name '20*' ! -name '*.part' | sort | tail -1)
find "$DEST" -mindepth 1 -maxdepth 1 -type d -name '20*.part' -exec rm -rf {} +
mkdir "$WORK"

DBS=$("$MYSQL" -N -e "SHOW DATABASES" | tr -d '\r' | awk -v m="$MASTER" '$0 == m || /^es_/')
grep -qx "$MASTER" <<< "$DBS" || { say "BACKUP FAILED: no database called $MASTER"; exit 1; }
COUNT=0
for DB in $DBS; do
  "$MYSQLDUMP" --single-transaction --quick --routines --triggers "$DB" | gzip > "$WORK/$DB.sql.gz"
  # The last line is only written when a dump ran to the end.
  END=$(gzip -dc "$WORK/$DB.sql.gz" | tail -5)
  grep -q "Dump completed" <<< "$END" || { say "BACKUP FAILED: the copy of $DB is not whole"; exit 1; }
  COUNT=$((COUNT + 1))
done

# Photos unchanged since the last backup are linked to it, so two weeks of
# backups take little more room than one.
[ -d "$STORAGE" ] || { say "BACKUP FAILED: no photo folder at $STORAGE"; exit 1; }
command -v rsync > /dev/null || { say "BACKUP FAILED: rsync is not installed. Run: sudo apt install rsync"; exit 1; }
LINK=()
if [ -n "$LAST" ] && [ -d "$LAST/photos" ]; then LINK=(--link-dest="$LAST/photos"); fi
# 24 means a file was deleted while it was being read, which is not a fault.
rsync -a ${LINK[@]+"${LINK[@]}"} "$STORAGE/" "$WORK/photos/" || [ $? -eq 24 ]

mv "$WORK" "$DEST/$NAME"
find "$DEST" -mindepth 1 -maxdepth 1 -type d -name '20*' ! -name '*.part' | sort | head -n "-$KEEP" | while read -r OLD; do rm -rf "$OLD"; done
say "BACKUP OK: $COUNT databases and the photos, $(du -sh "$DEST/$NAME" | cut -f1), in $DEST/$NAME"
