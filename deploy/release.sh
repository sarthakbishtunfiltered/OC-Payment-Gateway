#!/usr/bin/env bash
# Install a new release from a zip, switch to it, check it is healthy, and go back to the previous one if it is not.
# Usage (as the deploy user): deploy/release.sh /path/to/OC-Payment-Gateway-N.zip
set -euo pipefail

ZIP="${1:?usage: release.sh <zip>}"
BASE="${OC_BASE:-/opt/oc-gateway}"
SERVICE="${OC_SERVICE:-oc-gateway}"
HEALTH_URL="${OC_HEALTH_URL:-http://127.0.0.1:6100/health}"
SYSTEMCTL="${OC_SYSTEMCTL:-sudo systemctl}"
KEEP="${OC_KEEP_RELEASES:-5}"

[ -f "$ZIP" ] || { echo "No such file: $ZIP" >&2; exit 1; }
[ -f "$BASE/.env" ] || { echo "Missing $BASE/.env. Create it from .env.oc.example first." >&2; exit 1; }
mkdir -p "$BASE/releases" "$BASE/data" "$BASE/backups"

NEW="$BASE/releases/$(date +%Y%m%d-%H%M%S)"
PREVIOUS="$(readlink -f "$BASE/current" 2>/dev/null || true)"
mkdir -p "$NEW"
unzip -q "$ZIP" -d "$NEW"
ln -s "$BASE/.env" "$NEW/.env"
rm -rf "$NEW/data"
ln -s "$BASE/data" "$NEW/data"

if [ "${OC_RELEASE_SKIP_INSTALL:-}" != "1" ]; then
  (cd "$NEW" && npm ci --omit=dev --no-audit --no-fund)
fi

# A backup first, from the version that is running now. A failed backup stops the release.
if [ -n "$PREVIOUS" ] && [ -f "$PREVIOUS/scripts/oc-backup.js" ] && [ "${OC_RELEASE_SKIP_BACKUP:-}" != "1" ]; then
  (cd "$PREVIOUS" && node scripts/oc-backup.js)
fi

ln -sfn "$NEW" "$BASE/current"
$SYSTEMCTL restart "$SERVICE"

healthy() {
  for _ in $(seq 1 30); do
    if curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}

if healthy; then
  echo "Release $(basename "$NEW") is healthy."
  # Keep the newest releases for rollback and delete older ones.
  ls -1dt "$BASE"/releases/*/ | tail -n +$((KEEP + 1)) | xargs -r rm -rf
else
  echo "Release $(basename "$NEW") did not become healthy." >&2
  if [ -n "$PREVIOUS" ] && [ -d "$PREVIOUS" ]; then
    ln -sfn "$PREVIOUS" "$BASE/current"
    $SYSTEMCTL restart "$SERVICE"
    echo "Went back to $(basename "$PREVIOUS")." >&2
  fi
  # Keep the failed copy for inspection, but never offer it as a rollback target.
  mv "$NEW" "$NEW-failed"

  exit 1
fi
