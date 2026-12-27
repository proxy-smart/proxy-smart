// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { Type } from '@sinclair/typebox'
import { toolForm } from '@maxhealth.tech/elysia-mcp/prefab'
import type { ToolMetadata } from '@maxhealth.tech/elysia-mcp'
import { formResult } from '../src/lib/ai/tool-form-tool'

const createRole: ToolMetadata = {
  path: '/admin/roles',
  method: 'POST',
  handler: () => ({}),
  schema: Type.Object({ name: Type.String(), description: Type.Optional(Type.String()) }),
}

type Result = ReturnType<typeof formResult>

function contentText(result: Result): string {
  return result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
}

function modelVisible(result: Result): string {
  return JSON.stringify([contentText(result), result.structuredContent])
}

describe('show_form result', () => {
  const form = toolForm('create_admin_roles', createRole)
  if (!form) throw new Error('no form for create_admin_roles')
  const result = formResult('create_admin_roles', createRole, form)

  it('tells the model what was asked for, and nothing of the form tree', () => {
    expect(contentText(result)).toContain('create_admin_roles')
    expect(result.structuredContent).toEqual({ tool: 'create_admin_roles', method: 'POST', path: '/admin/roles', submitted: false })
    expect(modelVisible(result)).not.toContain('$prefab')
    expect(modelVisible(result).length).toBeLessThan(600)
  })

  it('hands the form to the host app in _meta', () => {
    const views = Object.values(result._meta ?? {})
    expect(JSON.stringify(views)).toContain('$prefab')
    expect(JSON.stringify(views)).toContain('create_admin_roles')
  })
})
