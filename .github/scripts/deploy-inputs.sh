#!/usr/bin/env bash
# SPDX-FileCopyrightText: Max Health Inc.
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
# Sourced by the deploy workflows: image selection, extra environment and downstream image repositories.

IMAGE_REPOSITORY_PATTERN='^[a-z0-9]+([._-][a-z0-9]+)*(:[0-9]+)?(/[a-z0-9]+([._-][a-z0-9]+)*)+$'

# Registry and first path segment, e.g. ghcr.io/owner; Docker Hub repositories carry no registry host.
image_namespace() {
  local first="${1%%/*}" rest="${1#*/}"
  case "$first" in
    *.*|*:*|localhost) printf '%s/%s\n' "$first" "${rest%%/*}" ;;
    *) printf 'docker.io/%s\n' "$first" ;;
  esac
}

image_registry() {
  local namespace
  namespace="$(image_namespace "$1")"
  printf '%s\n' "${namespace%%/*}"
}

is_domain_name() {
  [[ "${1:-}" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$ ]]
}

image_exists() {
  docker manifest inspect "$1" >/dev/null 2>&1
}

# Prints the image to deploy: EXTENDED_IMAGE:IMAGE_TAG once that tag exists, else STANDARD_IMAGE:IMAGE_TAG.
# Polls every POLL_SECONDS for up to WAIT_SECONDS; a missing or invalid extended image falls back with a warning.
resolve_backend_image() {
  local standard="${STANDARD_IMAGE:?}:${IMAGE_TAG:?}"
  local extended="${EXTENDED_IMAGE:-}"
  local wait="${WAIT_SECONDS:-1200}" poll="${POLL_SECONDS:-30}" waited=0
  if [ -z "$extended" ]; then
    printf '%s\n' "$standard"
    return 0
  fi
  if ! [[ "$extended" =~ $IMAGE_REPOSITORY_PATTERN ]]; then
    echo "::warning::The extended backend image is not an image repository without a tag; deploying ${standard}" >&2
    printf '%s\n' "$standard"
    return 0
  fi
  until image_exists "${extended}:${IMAGE_TAG}"; do
    if [ "$waited" -ge "$wait" ]; then
      echo "::warning::${extended}:${IMAGE_TAG} did not appear within ${wait}s; deploying ${standard}" >&2
      printf '%s\n' "$standard"
      return 0
    fi
    sleep "$poll"
    waited=$((waited + poll))
  done
  printf '%s\n' "${extended}:${IMAGE_TAG}"
}

# Reads KEY=VALUE lines from EXTRA_ENV and prints them normalized; blank lines and # comments are skipped.
# Fails on a malformed line or on a key in the reserved list given as arguments; never prints a value in an error.
validate_extra_env() {
  local line key number=0 failed=0
  local -A seen=()
  while IFS= read -r line || [ -n "$line" ]; do
    number=$((number + 1))
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]] && continue
    key="${line%%=*}"
    if [[ "$line" != *=* ]] || ! [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
      echo "::error::Extra environment line ${number} is not KEY=VALUE with a key of letters, digits and underscores" >&2
      failed=1
    elif [[ " $* " == *" ${key} "* ]]; then
      echo "::error::Extra environment line ${number} sets ${key}, which the deploy sets itself" >&2
      failed=1
    elif [ -n "${seen[$key]:-}" ]; then
      echo "::error::Extra environment line ${number} sets ${key} again" >&2
      failed=1
    else
      seen[$key]=1
      printf '%s\n' "$line"
    fi
  done <<< "${EXTRA_ENV:-}"
  return "$failed"
}

# Turns a comma-separated owner/repo list into a JSON array of {owner, name}; malformed entries are skipped with a warning.
downstream_repos_json() {
  local entry entries=() IFS=,
  for entry in ${1:-}; do
    entry="${entry//[[:space:]]/}"
    [ -z "$entry" ] && continue
    if [[ "$entry" =~ ^([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)$ ]]; then
      entries+=("{\"owner\":\"${BASH_REMATCH[1]}\",\"name\":\"${BASH_REMATCH[2]}\"}")
    else
      echo "::warning::Skipping '${entry}': downstream image repositories are owner/repo" >&2
    fi
  done
  printf '[%s]\n' "${entries[*]}"
}

# Prints a service's resolved environment as an env file, read from `docker compose config --format json` on stdin.
# The JavaScript runs under the command given after the service name, so the server needs no JSON tool of its own.
service_env() {
  local service="$1"
  shift
  "$@" -e '
    const config = JSON.parse(require("fs").readFileSync(0, "utf8"))
    const name = process.argv.at(-1)
    const service = config.services?.[name]
    if (!service) { console.error(`No service ${name} in the compose config`); process.exit(1) }
    for (const [key, raw] of Object.entries(service.environment ?? {})) {
      if (raw === null) continue
      const value = String(raw).replaceAll("$$", "$")
      if (/[\r\n]/.test(value)) { console.error(`${key} spans several lines, which an env file cannot hold`); process.exit(1) }
      console.log(`${key}=${value}`)
    }' "$service"
}

# Prints where beta deploys: the target asked for ($1), else the configured one ($2), else the VPS.
beta_deploy_target() {
  local target="${1:-${2:-vps}}"
  case "$target" in
    vps|aws) printf '%s\n' "$target" ;;
    *) echo "::error::Beta deploy target '${target}' is neither vps nor aws" >&2; return 1 ;;
  esac
}

# Starts workflow $2 on ref $3 of repository $1 with request_id $4 and the -f fields after it, and prints the id of the
# run whose title carries [request_id]. Polls every POLL_SECONDS for up to WAIT_SECONDS; gh needs GH_TOKEN.
remote_workflow_start() {
  local repo="$1" workflow="$2" ref="$3" request_id="$4" run
  local wait="${WAIT_SECONDS:-300}" poll="${POLL_SECONDS:-10}" waited=0
  shift 4
  gh workflow run "$workflow" --repo "$repo" --ref "$ref" -f "request_id=${request_id}" "$@" >&2 || return 1
  until run="$(gh run list --repo "$repo" --workflow "$workflow" --event workflow_dispatch --limit 50 --json databaseId,displayTitle \
      --jq ".[] | select(.displayTitle | contains(\"[${request_id}]\")) | .databaseId" | head -n 1)" && [ -n "$run" ]; do
    if [ "$waited" -ge "$wait" ]; then
      echo "::error::No ${workflow} run in ${repo} carries request ${request_id} after ${wait}s" >&2
      return 1
    fi
    sleep "$poll"
    waited=$((waited + poll))
  done
  printf '%s\n' "$run"
}
