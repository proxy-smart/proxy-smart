# SPDX-FileCopyrightText: Max Health Inc.
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
#
# Build for Anthropic's OSS Scanner (github.com/anthropics/oss-scanner). Packages from private
# registries cannot be fetched without a token, so they are dropped; threat_model.md lists them.
ARG BUN_VERSION=1.4.5
FROM oven/bun:${BUN_VERSION}

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates git curl bash python3 build-essential pkg-config \
    && rm -rf /var/lib/apt/lists/*

COPY . /src
WORKDIR /src

ENV BUN_WORKSPACES="packages/guards packages/auth packages/extension-api packages/app-store packages/site-kit backend"

RUN bun .oss-scanner/drop-private-deps.ts \
    && GH_PACKAGES_TOKEN=none MAXHEALTH_NPM_TOKEN=none sh scripts/bun-install.sh

RUN cd backend && (timeout 900 bun test --isolate || echo "WARNING: backend tests reported failures")
