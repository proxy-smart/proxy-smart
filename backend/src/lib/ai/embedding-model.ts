// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock'
import { createOpenAI } from '@ai-sdk/openai'
import { fromNodeProviderChain } from '@aws-sdk/credential-providers'
import type { EmbeddingModel } from 'ai'

export const EMBEDDING_PROVIDERS = ['openai', 'bedrock', 'none'] as const
export type EmbeddingProvider = (typeof EMBEDDING_PROVIDERS)[number]

export type EmbeddingSettings =
  | { provider: 'openai'; model: string; apiKey?: string; baseUrl?: string }
  | { provider: 'bedrock'; model: string; region?: string }

const DEFAULT_MODELS = {
  openai: 'text-embedding-3-small',
  bedrock: 'amazon.titan-embed-text-v2:0',
} as const

function isEmbeddingProvider(value: string): value is EmbeddingProvider {
  return EMBEDDING_PROVIDERS.some((provider) => provider === value)
}

export type EmbeddingEnv = Partial<Record<'EMBEDDING_PROVIDER' | 'EMBEDDING_MODEL' | 'EMBEDDING_BASE_URL' | 'OPENAI_API_KEY' | 'AWS_REGION', string>>

/** Null means documentation search is off. Without EMBEDDING_PROVIDER, an OpenAI key alone selects OpenAI. */
export function resolveEmbeddingSettings(env: EmbeddingEnv): EmbeddingSettings | null {
  const value = (name: keyof EmbeddingEnv) => env[name]?.trim() || undefined
  const apiKey = value('OPENAI_API_KEY')
  const requested = value('EMBEDDING_PROVIDER') ?? (apiKey ? 'openai' : 'none')

  if (!isEmbeddingProvider(requested)) {
    throw new Error(`EMBEDDING_PROVIDER must be one of ${EMBEDDING_PROVIDERS.join(', ')}; got "${requested}"`)
  }

  switch (requested) {
    case 'none':
      return null
    case 'bedrock':
      return { provider: 'bedrock', model: value('EMBEDDING_MODEL') ?? DEFAULT_MODELS.bedrock, region: value('AWS_REGION') }
    case 'openai': {
      const baseUrl = value('EMBEDDING_BASE_URL')
      if (!apiKey && !baseUrl) {
        throw new Error('EMBEDDING_PROVIDER=openai needs OPENAI_API_KEY, or EMBEDDING_BASE_URL for an OpenAI-compatible server')
      }
      return {
        provider: 'openai',
        model: value('EMBEDDING_MODEL') ?? DEFAULT_MODELS.openai,
        ...(apiKey ? { apiKey } : {}),
        ...(baseUrl ? { baseUrl } : {}),
      }
    }
  }
}

export function createEmbeddingModel(settings: EmbeddingSettings): Exclude<EmbeddingModel, string> {
  switch (settings.provider) {
    case 'openai':
      return createOpenAI({ apiKey: settings.apiKey ?? '', ...(settings.baseUrl ? { baseURL: settings.baseUrl } : {}) })
        .embedding(settings.model)
    case 'bedrock':
      return createAmazonBedrock({ region: settings.region, credentialProvider: fromNodeProviderChain() })
        .embedding(settings.model)
  }
}

/** Identifies the vectors in the cache, so switching provider, endpoint or model re-embeds the docs. */
export function embeddingCacheKey(settings: EmbeddingSettings): string {
  const endpoint = settings.provider === 'openai' ? settings.baseUrl : settings.region
  return [settings.provider, endpoint, settings.model].filter(Boolean).join(':')
}
