// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { escapeHtml } from '@maxhealth.tech/prefab'

export interface ActionEmail {
  heading: string
  /** Paragraphs and lists as HTML, every value in them already escaped. */
  body: string
  action: { label: string; url: string }
  ifUnexpected: string
}

/** The one layout of an email that asks its reader to open an app. */
export function actionEmailHtml({ heading, body, action, ifUnexpected }: ActionEmail): string {
  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; color: #1a1a1a;">
  <div style="border-bottom: 2px solid #0066cc; padding-bottom: 16px; margin-bottom: 24px;">
    <h2 style="margin: 0; color: #0066cc;">${escapeHtml(heading)}</h2>
  </div>

  ${body}

  <div style="text-align: center; margin: 32px 0;">
    <a href="${escapeHtml(action.url)}"
       style="background-color: #0066cc; color: white; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: 500;">
      ${escapeHtml(action.label)}
    </a>
  </div>

  <p style="color: #666; font-size: 13px;">
    ${escapeHtml(ifUnexpected)}
  </p>

  <hr style="border: none; border-top: 1px solid #eee; margin: 24px 0;">
  <p style="color: #999; font-size: 12px;">
    This is an automated notification. Do not reply to this email.
  </p>
</body>
</html>`
}
