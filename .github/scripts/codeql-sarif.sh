#!/usr/bin/env bash
# SPDX-FileCopyrightText: Max Health Inc.
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

# Names the CodeQL results artifact of the checked-out tree and, with REUSE=true, downloads this
# repository's newest unexpired one into SARIF_DIR. Sets the step output found=true on a download.
# Env: LANGUAGE, SARIF_DIR, REUSE, GH_TOKEN, GITHUB_REPOSITORY, GITHUB_ENV, GITHUB_OUTPUT.

set -uo pipefail

NAME="codeql-sarif-${LANGUAGE:?}-$(git rev-parse 'HEAD^{tree}')"
echo "SARIF_ARTIFACT=$NAME" >> "$GITHUB_ENV"

found=false
if [ "${REUSE:-false}" = true ]; then
  id=$(gh api "repos/$GITHUB_REPOSITORY/actions/artifacts?name=$NAME&per_page=30" \
    --jq '[.artifacts[] | select(.expired | not) | select(.workflow_run.head_repository_id == .workflow_run.repository_id)][0].id // empty' 2>&1)
  if ! [[ "$id" =~ ^[0-9]*$ ]]; then
    echo "::warning::Could not look up earlier CodeQL results, so CodeQL analyses again. ${id//$'\n'/ }"
    id=""
  fi
  if [ -n "$id" ] && gh api "repos/$GITHUB_REPOSITORY/actions/artifacts/$id/zip" > "$RUNNER_TEMP/sarif.zip" \
    && mkdir -p "${SARIF_DIR:?}" && unzip -qo "$RUNNER_TEMP/sarif.zip" -d "$SARIF_DIR" \
    && compgen -G "$SARIF_DIR/*.sarif" > /dev/null; then
    found=true
    echo "::notice::Tree ${NAME##*-} was analysed already; uploading those results for $GITHUB_REF."
  fi
fi
echo "found=$found" >> "$GITHUB_OUTPUT"
