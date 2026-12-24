// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { useData, type Theme } from 'vitepress'
import DefaultTheme from 'vitepress/theme'
import { h } from 'vue'
import type { DocsTheme } from '../release'
import './release.css'

const ReleaseLink = () => {
  const { release } = useData<DocsTheme>().theme.value
  return release && h('a', { class: 'docs-release', href: release.notes, title: 'Release notes' }, release.label)
}

const theme: Theme = {
  extends: DefaultTheme,
  Layout: () => h(DefaultTheme.Layout, null, { 'nav-bar-content-before': () => h(ReleaseLink) }),
}

export default theme
