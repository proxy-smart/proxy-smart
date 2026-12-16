#!/usr/bin/env bash
# SPDX-FileCopyrightText: Max Health Inc.
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

# Holds a version to one commit. Prints the commit <version> was released from when HEAD is part of it, nothing when
# the version is free, and fails when it was released from other code or a newer release of its stage exists.
# Usage: check-release-version.sh <version>

set -euo pipefail

VERSION="${1:?usage: check-release-version.sh <version>}"

refuse() {
  echo "::error::$1" >&2
  exit 1
}

[[ "$VERSION" =~ ^([0-9]+\.[0-9]+\.[0-9]+-(alpha|beta|RELEASE)\.[0-9]+)\.[0-9a-f]+$ ]] \
  || refuse "$VERSION is not a release version such as 1.2.3-beta.202601021504.0a1b2c3d4."
BUILD="${BASH_REMATCH[1]}"
STAGE="${BASH_REMATCH[2]}"

TAGS=$(git ls-remote --tags origin "v*-$STAGE.*")

NEWEST=$(sed -nE "s#^.*refs/tags/v([0-9.]+-$STAGE\.[0-9]+)\.[0-9a-f]+(\^\{\})?\$#\1#p" <<< "$TAGS" | sort -V | tail -n 1)
if [ -n "$NEWEST" ] && [ "$NEWEST" != "$BUILD" ] && [ "$(printf '%s\n%s\n' "$BUILD" "$NEWEST" | sort -V | tail -n 1)" = "$NEWEST" ]; then
  refuse "$VERSION is superseded: $NEWEST is already released. Run the newest release again instead."
fi

RELEASED=$(awk -v ref="refs/tags/v$VERSION" '$2 == ref || $2 == ref "^{}" { commit = $1 } END { print commit }' <<< "$TAGS")
[ -n "$RELEASED" ] || exit 0

HEAD_COMMIT=$(git rev-parse HEAD)
if [ "$RELEASED" != "$HEAD_COMMIT" ] && ! git merge-base --is-ancestor "$HEAD_COMMIT" "$RELEASED" 2>/dev/null; then
  refuse "$VERSION is already released from $RELEASED, and $HEAD_COMMIT is not part of it. New code needs its own version (docs/tutorials/version-management.md)."
fi
printf '%s\n' "$RELEASED"
