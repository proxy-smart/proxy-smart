// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import type { FeedRow, SharedFeedBackend } from '../../src/lib/cache/shared-feed'

/** The shared database of several nodes under test. */
export class MemoryFeed implements SharedFeedBackend {
  readonly rows: FeedRow[] = []
  async add(value: string, expiresAt: number): Promise<void> {
    this.rows.push({ id: this.rows.length + 1, value, expiresAt })
  }
  async after(id: number, now: number): Promise<FeedRow[]> {
    return this.rows.filter((row) => row.id > id && row.expiresAt > now)
  }
  dispose(): void {}
}
