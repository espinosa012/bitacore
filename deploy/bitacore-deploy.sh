#!/usr/bin/env bash
# Deploys a commit of origin/main to the VPS and rolls back if the health check fails.
#
# Installed as /usr/local/bin/bitacore-deploy (root:root, 0755). It is run by the
# GitHub Actions deploy job over SSH as the restricted `deploy` user, through
# `sudo -n /usr/local/bin/bitacore-deploy <sha>` (forced command in authorized_keys).
#
# It is never executed from the checkout: the checkout is writable by the app user,
# so running it from there would let the app escalate to root.
#
# Usage: bitacore-deploy <40-char commit sha on origin/main>
set -euo pipefail

APP_DIR="${BITACORE_DIR:-/opt/bitacore}"
APP_USER="${BITACORE_USER:-bitacore}"
SERVICE="${BITACORE_SERVICE:-bitacore}"
HEALTH_URL="${BITACORE_HEALTH_URL:-http://127.0.0.1:8766/api/status}"
HEALTH_TIMEOUT="${BITACORE_HEALTH_TIMEOUT:-60}"
LOCK_FILE=/run/lock/bitacore-deploy.lock

log() { printf '[bitacore-deploy] %s\n' "$*"; }
die() { log "ERROR: $*" >&2; exit 1; }

SHA="${1:-}"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || die "a full 40-character commit sha is required"

exec 9>"$LOCK_FILE"
flock -w 300 9 || die "another deployment is still running"

as_app() { sudo -u "$APP_USER" HOME="$APP_DIR" "$@"; }

cd "$APP_DIR"
as_app git fetch --quiet origin main
as_app git cat-file -e "${SHA}^{commit}" 2>/dev/null || die "commit $SHA not found"
as_app git merge-base --is-ancestor "$SHA" origin/main || die "commit $SHA is not on origin/main"

PREV="$(as_app git rev-parse HEAD)"
if [[ "$PREV" == "$SHA" ]]; then
  log "already at $SHA, nothing to do"
  exit 0
fi

healthy() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT))
  while (( SECONDS < deadline )); do
    if curl -fsS --max-time 5 "$HEALTH_URL" 2>/dev/null | grep -q '"connected":true'; then
      return 0
    fi
    sleep 2
  done
  return 1
}

switch_to() {
  local target="$1" from="$2"
  as_app git checkout --quiet --force -B main "$target"
  if ! as_app git diff --quiet "$from" "$target" -- package.json package-lock.json; then
    log "dependencies changed, running npm ci"
    as_app npm ci --omit=dev --no-audit --no-fund --loglevel=error
  fi
  systemctl restart "$SERVICE"
}

log "deploying ${SHA:0:7} (previous ${PREV:0:7})"
switch_to "$SHA" "$PREV"

if healthy; then
  log "deployed ${SHA:0:7}"
  exit 0
fi

log "health check failed, rolling back to ${PREV:0:7}"
journalctl -u "$SERVICE" -n 30 --no-pager >&2 || true
switch_to "$PREV" "$SHA"
if healthy; then
  die "deployment of ${SHA:0:7} failed; rolled back to ${PREV:0:7}"
fi
die "deployment of ${SHA:0:7} failed and the rollback to ${PREV:0:7} is not healthy either"
