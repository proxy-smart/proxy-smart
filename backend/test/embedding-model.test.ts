// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, it, expect } from 'bun:test'
import { createEmbeddingModel, resolveEmbeddingSettings } from '../src/lib/ai/embedding-model'

describe('resolveEmbeddingSettings', () => {
  it('is off without a provider or an OpenAI key', () => {
    expect(resolveEmbeddingSettings({})).toBeNull()
  })

  it('keeps OpenAI for deployments that only set OPENAI_API_KEY', () => {
    expect(resolveEmbeddingSettings({ OPENAI_API_KEY: 'sk-test' })).toEqual({
      provider: 'openai',
      model: 'text-embedding-3-small',
      apiKey: 'sk-test',
    })
  })

  it('uses Bedrock with the task credentials and the region the task runs in', () => {
    expect(resolveEmbeddingSettings({ EMBEDDING_PROVIDER: 'bedrock', AWS_REGION: 'eu-central-1' })).toEqual({
      provider: 'bedrock',
      model: 'amazon.titan-embed-text-v2:0',
      region: 'eu-central-1',
    })
  })

  it('reaches an OpenAI-compatible server without a key', () => {
    expect(resolveEmbeddingSettings({
      EMBEDDING_PROVIDER: 'openai',
      EMBEDDING_BASE_URL: 'http://ollama:11434/v1',
      EMBEDDING_MODEL: 'nomic-embed-text',
    })).toEqual({
      provider: 'openai',
      model: 'nomic-embed-text',
      baseUrl: 'http://ollama:11434/v1',
    })
  })

  it('turns search off on request even when a key is present', () => {
    expect(resolveEmbeddingSettings({ EMBEDDING_PROVIDER: 'none', OPENAI_API_KEY: 'sk-test' })).toBeNull()
  })

  it('refuses an unknown provider instead of guessing', () => {
    expect(() => resolveEmbeddingSettings({ EMBEDDING_PROVIDER: 'cohere' })).toThrow(/EMBEDDING_PROVIDER/)
  })

  it('refuses OpenAI without a key or a base URL', () => {
    expect(() => resolveEmbeddingSettings({ EMBEDDING_PROVIDER: 'openai' })).toThrow(/OPENAI_API_KEY/)
  })
})

describe('createEmbeddingModel', () => {
  it('builds the configured provider and model', () => {
    const bedrock = createEmbeddingModel({ provider: 'bedrock', model: 'amazon.titan-embed-text-v2:0', region: 'us-east-1' })
    expect(bedrock.provider).toContain('bedrock')
    expect(bedrock.modelId).toBe('amazon.titan-embed-text-v2:0')

    const openai = createEmbeddingModel({ provider: 'openai', model: 'nomic-embed-text', baseUrl: 'http://ollama:11434/v1' })
    expect(openai.modelId).toBe('nomic-embed-text')
  })
})
