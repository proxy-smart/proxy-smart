#!/usr/bin/env bash
# SPDX-FileCopyrightText: Max Health Inc.
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

# Drops third-party apt sources that fail to fetch; Ubuntu's own archives are never dropped.

set -euo pipefail

SOURCES_DIR="${APT_SOURCES_DIR:-/etc/apt/sources.list.d}"

LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT

sudo apt-get update 2>&1 | tee "$LOG" || true

mapfile -t BASES < <(
  {
    sed -nE 's#^(E|W|Err):?.*Failed to fetch (https?://[^ ]+)/dists/.*#\2#p' "$LOG"
    sed -nE "s#^(E|W): The repository '(https?://[^ ]+) .*#\2#p" "$LOG"
  } | grep -vE '^https?://([^/]*\.)?ubuntu\.com(/|$)' | sort -u
)

for base in "${BASES[@]}"; do
  while IFS= read -r file; do
    echo "::warning::Dropping apt source $file: $base could not be fetched"
    sudo rm -f "$file"
  done < <(grep -rlF -- "$base" "$SOURCES_DIR" 2>/dev/null || true)
done

sudo apt-get update
