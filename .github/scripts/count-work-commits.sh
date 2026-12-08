#!/usr/bin/env bash
# SPDX-FileCopyrightText: Max Health Inc.
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

# Counts commits in <range> that are not releaser bookkeeping (version stamps, absorb merges).
# Usage: count-work-commits.sh <base>..<head>

set -euo pipefail

RANGE="${1:?usage: count-work-commits.sh <base>..<head>}"

git log --format=%s "$RANGE" | grep -c -v -e '🔄 Update version' -e 'proxy-smart-releaser' || true
