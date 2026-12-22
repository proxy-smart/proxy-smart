// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

type BuildEnv = Partial<Record<'BUILD_VERSION' | 'BUILD_SHA' | 'GITHUB_SHA', string>>

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const SHA = /^[0-9a-f]{7,40}$/

/** The version the build was released as (BUILD_VERSION), else package.json's, with the build commit as +sha. */
export function buildVersion(packageVersion: string, env: BuildEnv): string {
  const stamped = env.BUILD_VERSION?.trim() ?? ''
  const version = VERSION.test(stamped) ? stamped : packageVersion
  const sha = (env.BUILD_SHA || env.GITHUB_SHA || '').trim().toLowerCase()
  if (!SHA.test(sha)) return version
  return version.includes(sha) ? version : `${version}+${sha}`
}
