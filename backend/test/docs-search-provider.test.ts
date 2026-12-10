// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DIMENSIONS = 64

function bagOfWords(text: string): number[] {
  const vector: number[] = Array.from({ length: DIMENSIONS }, () => 0)
  for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    let hash = 0
    for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) % DIMENSIONS
    vector[hash] += 1
  }
  return vector
}

const requests: string[][] = []
let server: ReturnType<typeof Bun.serve>
let root = ''
const saved = new Map<string, string | undefined>()

function setEnv(name: string, value: string | undefined) {
  if (!saved.has(name)) saved.set(name, process.env[name])
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body: unknown = await req.json()
      const input = typeof body === 'object' && body !== null && 'input' in body && Array.isArray(body.input)
        ? body.input.map(String)
        : []
      requests.push(input)
      return Response.json({
        object: 'list',
        data: input.map((text, index) => ({ object: 'embedding', index, embedding: bagOfWords(text) })),
        model: 'local-embedder',
        usage: { prompt_tokens: 1, total_tokens: 1 },
      })
    },
  })

  root = mkdtempSync(join(tmpdir(), 'docs-search-'))
  const docs = join(root, 'docs')
  mkdirSync(docs)
  const filler = ' This sentence pads the section to a realistic length.'.repeat(8)
  writeFileSync(join(docs, 'scopes.md'), `# SMART scopes\n\nPatient scopes limit an app to one patient record.${filler}`)
  writeFileSync(join(docs, 'dicom.md'), `# DICOMweb\n\nImaging studies are served over QIDO and WADO.${filler}`)

  setEnv('RAG_DOCS_DIR', docs)
  setEnv('DATA_DIR', join(root, 'data'))
  setEnv('OPENAI_API_KEY', undefined)
  setEnv('EMBEDDING_PROVIDER', 'openai')
  setEnv('EMBEDDING_BASE_URL', `http://localhost:${server.port}/v1`)
  setEnv('EMBEDDING_MODEL', 'local-embedder')
})

afterAll(async () => {
  await server.stop(true)
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  rmSync(root, { recursive: true, force: true })
})

describe('documentation search with a self-hosted embedding server', () => {
  it('indexes and answers through the configured endpoint, with no OpenAI key', async () => {
    const { searchDocumentation } = await import('../src/lib/ai/rag-tools')
    const result = await searchDocumentation('imaging studies over WADO', 1)

    expect(result.documents[0]?.title).toBe('DICOMweb')
    expect(requests.flat().some((text) => text.includes('Patient scopes'))).toBe(true)
  })
})
