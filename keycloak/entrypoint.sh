#!/bin/bash
# SPDX-FileCopyrightText: Max Health Inc.
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
# Starts Keycloak; on start, also assigns the kc-admin-api client scope to the Admin API clients.

KCADM=/opt/keycloak/bin/kcadm.sh

log() { echo "[admin-api-scope] $*" >&2; }

ensure_admin_api_scope() {
  local user="${KC_BOOTSTRAP_ADMIN_USERNAME:-${KEYCLOAK_ADMIN:-}}"
  local clients="${PROXY_SMART_ADMIN_API_CLIENTS:-admin-service admin-ui}"
  local path="${KC_HTTP_RELATIVE_PATH:-${PROXY_SMART_KC_RELATIVE_PATH:-}}"
  export KC_CLI_PASSWORD="${KC_BOOTSTRAP_ADMIN_PASSWORD:-${KEYCLOAK_ADMIN_PASSWORD:-}}"
  if [ -z "$user" ] || [ -z "$KC_CLI_PASSWORD" ] || [ -z "${clients// }" ]; then
    log "no bootstrap admin credentials or clients; skipping"
    return 0
  fi

  local cfg signed_in=''
  cfg=$(mktemp)
  trap 'rm -f "$cfg"' RETURN
  kcadm() { "$KCADM" "$@" --config "$cfg"; }

  for _ in $(seq 1 60); do
    if kcadm config credentials --server "http://localhost:${KC_HTTP_PORT:-8080}${path%/}" \
      --realm master --user "$user" >/dev/null 2>&1; then
      signed_in=1
      break
    fi
    sleep 5
  done
  [ -n "$signed_in" ] || { log "master admin sign-in failed; skipping"; return 0; }

  local realm scope client id
  for realm in $(kcadm get realms --fields realm --format csv --noquotes | grep -vx master); do
    scope=$(kcadm get client-scopes -r "$realm" --fields id,name --format csv --noquotes | grep ',kc-admin-api$' | cut -d, -f1)
    [ -n "$scope" ] || { log "$realm: no kc-admin-api client scope"; continue; }
    for client in $clients; do
      id=$(kcadm get clients -r "$realm" -q clientId="$client" --fields id --format csv --noquotes | head -1)
      [ -n "$id" ] || continue
      if kcadm get "clients/$id/default-client-scopes" -r "$realm" --fields name --format csv --noquotes | grep -qx kc-admin-api; then
        continue
      fi
      if kcadm get "clients/$id/optional-client-scopes" -r "$realm" --fields name --format csv --noquotes | grep -qx kc-admin-api; then
        log "$realm/$client: kc-admin-api is an optional scope; left as is"
        continue
      fi
      if kcadm update "clients/$id/default-client-scopes/$scope" -r "$realm" >/dev/null; then
        log "$realm/$client: assigned kc-admin-api as a default client scope"
      else
        log "$realm/$client: assigning kc-admin-api failed"
      fi
    done
  done
}

for arg in "$@"; do
  case "$arg" in
    start | start-dev)
      ensure_admin_api_scope &
      break
      ;;
  esac
done

exec /opt/keycloak/bin/kc.sh "$@"
