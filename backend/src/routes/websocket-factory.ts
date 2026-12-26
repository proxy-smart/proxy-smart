// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/**
 * WebSocket Monitoring Factory
 *
 * Creates Elysia WebSocket monitoring endpoints with a consistent pattern:
 * - Token-based authentication
 * - Subscribe/unsubscribe to events & analytics streams
 * - Client-side filtering
 * - Control actions (clear_logs, export_logs, etc.)
 *
 * Each domain (OAuth, Consent, etc.) provides its logger, filter logic,
 * and control action handlers.
 */

import { Elysia } from 'elysia'
import { decodeJwt } from 'jose'
import { Value } from '@sinclair/typebox/value'
import type { Tenant } from '@proxy-smart/extension-api'
import { validateAdminToken } from '../lib/auth'
import { currentTenant, runInTenant } from '../lib/tenant-context'
import { logger } from '../lib/logger'
import { isRecord, optionalString } from '../lib/type-guards'
import type { MonitoringLogger } from '../lib/events/journal'
import {
  ControlMessage,
  WebSocketClientFilters,
  WebSocketInfoResponse,
  WebSocketMessage,
  type WebSocketClient,
  type WebSocketMessageType,
  type ControlMessageType,
} from '../schemas/websocket'

function messageField(message: WebSocketMessageType, key: string): unknown {
  return isRecord(message.data) ? message.data[key] : undefined
}

/** Validated filter update with timeRange parsed to Dates; absent keys stay absent so a merge keeps them. */
export function toClientFilters(value: unknown): WebSocketClient['filters'] | undefined {
  if (!Value.Check(WebSocketClientFilters, value)) return undefined
  return {
    ...(value.eventTypes && { eventTypes: value.eventTypes }),
    ...(value.timeRange && { timeRange: { start: new Date(value.timeRange.start), end: new Date(value.timeRange.end) } }),
    ...(value.logLevel && { logLevel: value.logLevel }),
  }
}


// ─── Factory configuration ───────────────────────────────────────

export interface WebSocketFactoryConfig<TEvent, TAnalytics> {
  /** URL prefix, e.g. '/oauth/monitoring' */
  prefix: string
  /** Human-readable channel name for logs, e.g. 'OAuth' */
  channel: string
  /** OpenAPI tag for the info endpoint */
  tag: string
  /** The metrics logger instance */
  metricsLogger: MonitoringLogger<TEvent, TAnalytics>
  /** Subscription types exposed to clients */
  subscriptionTypes: string[]
  /** Apply client-side filters to events */
  applyEventFilters: (events: TEvent[], filters: WebSocketClient['filters']) => TEvent[]
  /** Execute domain-specific control actions */
  executeControlAction: (control: ControlMessageType, metricsLogger: MonitoringLogger<TEvent, TAnalytics>) => Promise<Record<string, unknown>>
  /** Optional: setup a 'logs' subscription (oauth has this, consent does not) */
  setupLogSubscription?: (client: WebSocketClient) => void
  /** Accepts an admin token or throws; defaults to read access on the admin API. */
  authenticate?: (token: string) => Promise<unknown>
}

/** Bun calls message handlers outside the upgrade request, so a client keeps the tenant it connected on. */
interface ConnectedClient extends WebSocketClient {
  tenant: Tenant | undefined
  unsubscribe: Map<string, () => void>
  token?: string
  expiry?: ReturnType<typeof setTimeout>
  end: (code: number, reason: string) => void
}

/** Application close code for a channel whose token expired, was revoked or lost its role. */
export const TOKEN_ENDED_CLOSE_CODE = 4001
const TOKEN_ENDED = 'Token expired or revoked'

function tokenExpiry(token: string): number | undefined {
  try {
    const { exp } = decodeJwt(token)
    return typeof exp === 'number' ? exp * 1000 : undefined
  } catch {
    return undefined
  }
}

// ─── Shared event filtering ──────────────────────────────────────

export function createEventFilter<TEvent>(
  typeOf: (event: TEvent) => string,
  timestampOf: (event: TEvent) => string,
): (events: TEvent[], filters: WebSocketClient['filters']) => TEvent[] {
  return (events, filters) => {
    let filtered = events

    const eventTypes = filters.eventTypes
    if (eventTypes && eventTypes.length > 0) {
      filtered = filtered.filter(event => eventTypes.includes(typeOf(event)))
    }

    const timeRange = filters.timeRange
    if (timeRange) {
      filtered = filtered.filter(event => {
        const eventTime = new Date(timestampOf(event))
        return eventTime >= timeRange.start && eventTime <= timeRange.end
      })
    }

    return filtered
  }
}

// ─── Shared control actions ──────────────────────────────────────

export interface BaseControlActionOptions {
  /** Domain-specific message logged for clear_logs */
  clearLogsMessage: string
}

export async function executeBaseControlAction<TEvent, TAnalytics>(
  control: ControlMessageType,
  metricsLogger: MonitoringLogger<TEvent, TAnalytics>,
  options: BaseControlActionOptions,
): Promise<Record<string, unknown>> {
  switch (control.action) {
    case 'clear_logs':
      logger.ws.info(options.clearLogsMessage)
      return { cleared: true, timestamp: new Date().toISOString() }

    case 'export_logs': {
      const events = metricsLogger.getRecentEvents({ limit: 1000 })
      const analytics = metricsLogger.getAnalytics()
      return { events, analytics, exportedAt: new Date().toISOString() }
    }

    default:
      throw new Error(`Unknown control action: ${control.action}`)
  }
}

export function createControlActionHandler<TEvent, TAnalytics>(
  options: BaseControlActionOptions,
): (control: ControlMessageType, metricsLogger: MonitoringLogger<TEvent, TAnalytics>) => Promise<Record<string, unknown>> {
  return (control, metricsLogger) => executeBaseControlAction(control, metricsLogger, options)
}

// ─── Factory function ────────────────────────────────────────────

export function createMonitoringWebSocket<TEvent, TAnalytics>(
  config: WebSocketFactoryConfig<TEvent, TAnalytics>,
) {
  const clients = new Map<string, ConnectedClient>()
  const authenticate = config.authenticate ?? ((token: string) => validateAdminToken(token, 'read'))

  function generateClientId(): string {
    return `${config.channel.toLowerCase()}_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
  }

  // ── Message handlers ───────────────────────────────────────────

  function closeEndedChannel(client: ConnectedClient) {
    clearTimeout(client.expiry)
    client.authenticated = false
    client.token = undefined
    client.ws.send(JSON.stringify({ type: 'auth_error', data: { message: TOKEN_ENDED } }))
    logger.ws.info(`${config.channel} monitoring WebSocket closed as its token ended`, { clientId: client.id })
    client.end(TOKEN_ENDED_CLOSE_CODE, TOKEN_ENDED)
  }

  async function tokenStillValid(token: string): Promise<boolean> {
    try {
      await authenticate(token)
      return true
    } catch {
      return false
    }
  }

  function watchExpiry(client: ConnectedClient, token: string) {
    clearTimeout(client.expiry)
    const expiresAt = tokenExpiry(token)
    if (expiresAt !== undefined) client.expiry = setTimeout(() => closeEndedChannel(client), Math.max(0, expiresAt - Date.now()))
  }

  async function handleAuth(client: ConnectedClient, message: WebSocketMessageType) {
    if (!message.token) {
      client.ws.send(JSON.stringify({ type: 'auth_error', data: { message: 'Token required' } }))
      return
    }

    try {
      await authenticate(message.token)
      client.authenticated = true
      client.token = message.token
      watchExpiry(client, message.token)
      logger.ws.info(`${config.channel} monitoring WebSocket client authenticated`, { clientId: client.id })
      client.ws.send(JSON.stringify({
        type: 'auth_success',
        data: { message: 'Authentication successful', timestamp: new Date().toISOString() },
      }))
    } catch {
      logger.ws.warn(`${config.channel} monitoring WebSocket authentication failed`, { clientId: client.id })
      client.ws.send(JSON.stringify({ type: 'auth_error', data: { message: 'Invalid token' } }))
    }
  }

  function handleSubscribe(client: ConnectedClient, message: WebSocketMessageType) {
    if (!client.authenticated) {
      client.ws.send(JSON.stringify({ type: 'error', data: { message: 'Authentication required' } }))
      return
    }

    const subscriptionType = optionalString(messageField(message, 'subscriptionType'))
    if (!subscriptionType) {
      client.ws.send(JSON.stringify({ type: 'error', data: { message: 'Subscription type required' } }))
      return
    }

    client.subscriptions.add(subscriptionType)

    switch (subscriptionType) {
      case 'events':
        setupEventSubscription(client)
        break
      case 'analytics':
        setupAnalyticsSubscription(client)
        break
      case 'logs':
        config.setupLogSubscription?.(client)
        break
    }

    client.ws.send(JSON.stringify({
      type: 'subscription_confirmed',
      data: { subscriptionType, timestamp: new Date().toISOString() },
    }))

    logger.ws.info(`${config.channel} monitoring WebSocket subscription added`, { clientId: client.id, subscriptionType })
  }

  function handleUnsubscribe(client: WebSocketClient, message: WebSocketMessageType) {
    const subscriptionType = optionalString(messageField(message, 'subscriptionType'))
    if (subscriptionType) {
      client.subscriptions.delete(subscriptionType)
      client.ws.send(JSON.stringify({
        type: 'unsubscription_confirmed',
        data: { subscriptionType, timestamp: new Date().toISOString() },
      }))
    }
  }

  function handleFilter(client: WebSocketClient, message: WebSocketMessageType) {
    if (!client.authenticated) {
      client.ws.send(JSON.stringify({ type: 'error', data: { message: 'Authentication required' } }))
      return
    }

    const filters = toClientFilters(messageField(message, 'filters'))
    if (filters) {
      client.filters = { ...client.filters, ...filters }
      client.ws.send(JSON.stringify({
        type: 'filter_updated',
        data: { filters: client.filters, timestamp: new Date().toISOString() },
      }))
    }
  }

  async function handleControl(client: WebSocketClient, message: WebSocketMessageType) {
    if (!client.authenticated) {
      client.ws.send(JSON.stringify({ type: 'error', data: { message: 'Authentication required' } }))
      return
    }

    const control = message.data
    if (!Value.Check(ControlMessage, control)) {
      client.ws.send(JSON.stringify({ type: 'error', data: { message: 'Control data required' } }))
      return
    }

    try {
      const result = await config.executeControlAction(control, config.metricsLogger)
      client.ws.send(JSON.stringify({
        type: 'control_result',
        data: { action: control.action, result, timestamp: new Date().toISOString() },
      }))
    } catch {
      client.ws.send(JSON.stringify({
        type: 'control_error',
        data: { action: control.action, message: 'Control action failed' },
      }))
    }
  }

  function handlePing(client: WebSocketClient) {
    client.ws.send(JSON.stringify({
      type: 'pong',
      data: { timestamp: new Date().toISOString(), clientId: client.id },
    }))
  }

  async function handleMessage(client: ConnectedClient, message: WebSocketMessageType) {
    try {
      if (client.token && message.type !== 'auth' && !(await tokenStillValid(client.token))) return closeEndedChannel(client)
      switch (message.type) {
        case 'auth': await handleAuth(client, message); break
        case 'subscribe': handleSubscribe(client, message); break
        case 'unsubscribe': handleUnsubscribe(client, message); break
        case 'filter': handleFilter(client, message); break
        case 'control': await handleControl(client, message); break
        case 'ping': handlePing(client); break
        default:
          client.ws.send(JSON.stringify({ type: 'error', data: { message: `Unknown message type: ${message.type}` } }))
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error'
      logger.ws.error(`Failed to handle ${config.channel} WebSocket message`, {
        error: errorMessage,
        clientId: client.id,
        messageType: message.type,
      })
      client.ws.send(JSON.stringify({ type: 'error', data: { message: 'Internal server error' } }))
    }
  }

  // ── Subscription setup ─────────────────────────────────────────

  function listen(client: ConnectedClient, subscriptionType: string, unsubscribe: () => void) {
    client.unsubscribe.get(subscriptionType)?.()
    client.unsubscribe.set(subscriptionType, unsubscribe)
  }

  function setupEventSubscription(client: ConnectedClient) {
    const recentEvents = config.metricsLogger.getRecentEvents({ limit: 50 })
    const filteredEvents = config.applyEventFilters(recentEvents, client.filters)
    client.ws.send(JSON.stringify({ type: 'events_data', data: { events: filteredEvents } }))

    listen(client, 'events', config.metricsLogger.subscribe((event) => {
      if (client.subscriptions.has('events') && client.authenticated) {
        const filtered = config.applyEventFilters([event], client.filters)
        if (filtered.length > 0) {
          client.ws.send(JSON.stringify({ type: 'events_update', data: { event: filtered[0] } }))
        }
      }
    }))
  }

  function setupAnalyticsSubscription(client: ConnectedClient) {
    const analytics = config.metricsLogger.getAnalytics()
    client.ws.send(JSON.stringify({ type: 'analytics_data', data: analytics }))

    listen(client, 'analytics', config.metricsLogger.subscribeAnalytics((analytics) => {
      if (client.subscriptions.has('analytics') && client.authenticated) {
        client.ws.send(JSON.stringify({ type: 'analytics_update', data: analytics }))
      }
    }))
  }

  // ── Build Elysia plugin ────────────────────────────────────────

  const plugin = new Elysia({ prefix: config.prefix })
    .ws('/websocket', {
      perMessageDeflate: true,

      open(ws) {
        const clientId = generateClientId()
        const client: ConnectedClient = {
          id: clientId,
          ws,
          authenticated: false,
          subscriptions: new Set(),
          filters: {},
          tenant: currentTenant(),
          unsubscribe: new Map(),
          end: (code, reason) => ws.close(code, reason),
        }
        clients.set(ws.id, client)
        logger.ws.info(`${config.channel} monitoring WebSocket connection opened`, { clientId })
        ws.send(JSON.stringify({
          type: 'welcome',
          data: { clientId, timestamp: new Date().toISOString() },
        }))
      },

      message(ws, message) {
        let parsedMessage: unknown
        try {
          parsedMessage = typeof message === 'string' ? JSON.parse(message) : message
        } catch {
          ws.send(JSON.stringify({ type: 'error', data: { message: 'Invalid message format' } }))
          return
        }
        if (!Value.Check(WebSocketMessage, parsedMessage)) {
          const type = isRecord(parsedMessage) ? optionalString(parsedMessage.type) : undefined
          const unknownType = type !== undefined && !Value.Check(WebSocketMessage.properties.type, type)
          ws.send(JSON.stringify({ type: 'error', data: { message: unknownType ? `Unknown message type: ${type}` : 'Invalid message format' } }))
          return
        }
        const validMessage = parsedMessage

        const client = clients.get(ws.id)
        if (!client) {
          ws.send(JSON.stringify({ type: 'error', data: { message: 'Client not found' } }))
          return
        }

        const handle = () => handleMessage(client, validMessage)
        void (client.tenant ? runInTenant(client.tenant, handle) : handle())
      },

      close(ws) {
        const client = clients.get(ws.id)
        if (client) {
          logger.ws.info(`${config.channel} monitoring WebSocket connection closed`, { clientId: client.id })
          clearTimeout(client.expiry)
          for (const unsubscribe of client.unsubscribe.values()) unsubscribe()
          clients.delete(ws.id)
        }
      },
    })
    .get('/websocket/info', () => ({
      endpoint: `${config.prefix}/websocket`,
      protocol: 'ws',
      supportedMessages: ['auth', 'subscribe', 'unsubscribe', 'filter', 'control', 'ping'],
      subscriptionTypes: config.subscriptionTypes,
    }), {
      response: { 200: WebSocketInfoResponse },
      detail: {
        summary: `${config.channel} WebSocket Connection Info`,
        description: `Get information about ${config.channel} monitoring WebSocket endpoint`,
        tags: [config.tag],
      },
    })

  return { plugin }
}
