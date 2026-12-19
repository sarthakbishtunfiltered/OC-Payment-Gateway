#!/usr/bin/env bash
# Go back to the release before the current one. Usage: deploy/rollback.sh
set -euo pipefail
BASE="${OC_BASE:-/opt/oc-gateway}"
SERVICE="${OC_SERVICE:-oc-gateway}"
SYSTEMCTL="${OC_SYSTEMCTL:-sudo systemctl}"
CURRENT="$(readlink -f "$BASE/current")"
PREVIOUS="$(ls -1dt "$BASE"/releases/*/ | sed 's#/$##' | grep -vxF "$CURRENT" | grep -v -- '-failed$' | head -n 1 || true)"
[ -n "$PREVIOUS" ] || { echo "There is no earlier release to go back to." >&2; exit 1; }
ln -sfn "$PREVIOUS" "$BASE/current"
$SYSTEMCTL restart "$SERVICE"
echo "Now running $(basename "$PREVIOUS"). The database was not changed: restore a backup separately if you need one (deploy/DEPLOY.md)."
