// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { defineConfigWithTheme } from 'vitepress'
import { docsRelease, REPOSITORY, type DocsTheme } from './release'

export default defineConfigWithTheme<DocsTheme>({
  title: 'Proxy Smart',
  description: 'Healthcare interoperability proxy — SMART App Launch 2.2.0, OAuth 2.0 & MCP',
  base: process.env.VITEPRESS_BASE || '/docs/',
  cleanUrls: true,
  ignoreDeadLinks: true,

  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: `${process.env.VITEPRESS_BASE || '/docs/'}logo.svg` }],
  ],

  themeConfig: {
    logo: '/logo.svg',
    release: docsRelease(process.env.BUILD_VERSION ?? ''),

    nav: [
      { text: 'Core', link: '/fhir-proxy' },
      { text: 'Administration', link: '/admin/' },
      { text: 'AI & MCP', link: '/MCP_HTTP_SERVER' },
      { text: 'Imaging', link: '/dicomweb-proxy' },
      { text: 'SMART on FHIR', link: '/SMART_2.2.0_CHECKLIST' },
    ],

    sidebar: [
      {
        text: 'Getting Started',
        items: [
          { text: 'Overview', link: '/' },
          { text: 'Deployment', link: '/deployment' },
          { text: 'Environment Variables', link: '/environment-variables' },
          { text: 'Packages', link: '/packages' },
        ],
      },
      {
        text: 'Core',
        collapsed: false,
        items: [
          { text: 'FHIR Proxy', link: '/fhir-proxy' },
          { text: 'AWS HealthLake', link: '/healthlake' },
          { text: 'OAuth & Authentication', link: '/oauth-authentication' },
          { text: 'Federated JWT Client Auth', link: '/federated-jwt' },
          { text: 'Patient API', link: '/patient-api' },
        ],
      },
      {
        text: 'Administration',
        collapsed: false,
        items: [
          { text: 'Overview', link: '/admin/' },
          { text: 'SMART Apps', link: '/admin/smart-apps' },
          { text: 'Scope Management', link: '/admin/scope-management' },
          { text: 'Launch Context', link: '/admin/launch-context' },
          { text: 'Users and Roles', link: '/admin/users' },
          { text: 'User Federation', link: '/admin/user-federation' },
          { text: 'Organizations', link: '/admin/organizations' },
          { text: 'Identity Providers', link: '/admin/identity-providers' },
          { text: 'FHIR and DICOM Servers', link: '/admin/fhir-servers' },
          { text: 'MCP Endpoint', link: '/admin/mcp-endpoint' },
          { text: 'Branding', link: '/admin/branding' },
          { text: 'Monitoring', link: '/admin/monitoring' },
        ],
      },
      {
        text: 'Apps',
        collapsed: false,
        items: [
          { text: 'Patient Picker', link: '/apps/patient-picker' },
          { text: 'Shared UI Library', link: '/shared-ui' },
        ],
      },
      {
        text: 'Imaging & DICOMweb',
        collapsed: false,
        items: [
          { text: 'DICOMweb Proxy', link: '/dicomweb-proxy' },
        ],
      },
      {
        text: 'MCP',
        collapsed: false,
        items: [
          { text: 'MCP HTTP Server', link: '/MCP_HTTP_SERVER' },
          { text: 'Backend API Tools', link: '/BACKEND_API_TOOLS' },
          { text: 'Admin API Reference', link: '/admin-api' },
        ],
      },
      {
        text: 'SMART on FHIR',
        collapsed: false,
        items: [
          { text: 'SMART 2.2.0 Checklist', link: '/SMART_2.2.0_CHECKLIST' },
          { text: 'Task-Based App Launch', link: '/task-launch' },
          { text: 'App State', link: '/app-state' },
          { text: 'Compliance Reports', link: '/compliance-reports' },
        ],
      },
      {
        text: 'Guides',
        collapsed: false,
        items: [
          { text: 'Version Management', link: '/tutorials/version-management' },
        ],
      },
    ],

    socialLinks: [
      { icon: 'github', link: REPOSITORY },
    ],

    search: {
      provider: 'local',
    },

    footer: {
      message: 'Proxy Smart — Healthcare Interoperability Platform',
      copyright: '© 2024–2026 Max Health Inc.',
    },
  },
})
