// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

export interface StartupSteps {
  ensureDatabase: () => Promise<void>
  loadExtensions: () => Promise<void>
  initializeServer: () => Promise<void>
}

/** The database comes first: extensions query it as they register, and the stores read it during init. */
export async function prepareStartup(steps: StartupSteps): Promise<void> {
  await steps.ensureDatabase()
  await steps.loadExtensions()
  await steps.initializeServer()
}
