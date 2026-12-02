#!/usr/bin/env bash
# Safe daily SQLite WAL backup + uploads sync to Amazon S3
# Requires: sqlite3, awscli, and an EC2 IAM Role with s3:PutObject/s3:ListBucket on $BACKUP_BUCKET
set -euo pipefail

DATA_DIR="${DATA_DIR:-/var/lib/harvestlink}"
BACKUP_BUCKET="${BACKUP_BUCKET:?Set BACKUP_BUCKET (e.g. s3://harvestlink-backups-yourname)}"
STAMP="$(date -u +%Y-%m-%d_%H%M%S)"
TMP_DB="/tmp/harvestlink-${STAMP}.sqlite"

# Online WAL-safe backup (never copy live SQLite WAL files with plain cp)
sqlite3 "${DATA_DIR}/marketplace.sqlite" ".backup '${TMP_DB}'"
gzip -f "${TMP_DB}"

aws s3 cp "${TMP_DB}.gz" "${BACKUP_BUCKET}/db/harvestlink-${STAMP}.sqlite.gz"
rm -f "${TMP_DB}.gz"

# Sync local uploads directory if S3 direct uploads are not enabled
if [ -d "${DATA_DIR}/uploads" ]; then
  aws s3 sync "${DATA_DIR}/uploads" "${BACKUP_BUCKET}/uploads/" --only-show-errors
fi

echo "[$(date -u)] HarvestLink backup uploaded to ${BACKUP_BUCKET}"
