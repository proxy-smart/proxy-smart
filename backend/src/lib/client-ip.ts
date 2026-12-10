// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { isIP } from 'node:net'
import { config } from '../config'
import { secretsEqual } from './hash'

/** The part of Bun's server that knows the socket peer; Elysia passes it as `server`. */
export interface PeerAddressSource {
  requestIP(request: Request): { address: string } | null
}

export interface ClientIpOptions {
  /** Defaults to TRUSTED_PROXY_HOPS. */
  trustedHops?: number
  /** The socket peer, when the caller already has it. */
  peer?: string | null
  /** Resolves the socket peer from the request when `peer` is not given. */
  server?: PeerAddressSource | null
  /** Defaults to CLOUDFRONT_ORIGIN_SECRET; null ignores CloudFront-Viewer-Address. */
  originSecret?: string | null
}

/** Carries the CloudFront origin secret; never forwarded past this backend. */
export const ORIGIN_VERIFY_HEADER = 'x-origin-verify'

type HeaderSource = Request | Headers | Record<string, string | undefined>

function header(source: HeaderSource, name: string): string | null {
  if (source instanceof Request) return source.headers.get(name)
  if (source instanceof Headers) return source.get(name)
  return source[name] ?? null
}

/** The address in CloudFront-Viewer-Address (`ip:port`, IPv6 with or without brackets), or undefined. */
function viewerAddress(value: string | null): string | undefined {
  const match = /^(?:\[([^\]]+)\]|(.+)):\d{1,5}$/.exec(value?.trim() ?? '')
  const address = match?.[1] ?? match?.[2] ?? ''
  return isIP(address) ? address : undefined
}

/** The viewer CloudFront saw, trusted only on requests carrying the distribution's origin secret. */
function cloudFrontViewer(source: HeaderSource, secret: string | null): string | undefined {
  const presented = header(source, ORIGIN_VERIFY_HEADER)
  if (!secret || !presented || !secretsEqual(presented, secret)) return undefined
  return viewerAddress(header(source, 'cloudfront-viewer-address'))
}

/**
 * The client address given a socket peer and `trustedHops` proxies that each append to
 * X-Forwarded-For. Entries left of the trusted ones were written by the client and are ignored.
 */
export function forwardedClientIp(
  header: string | null | undefined,
  peer: string | null | undefined,
  trustedHops: number,
): string | undefined {
  const fallback = peer || undefined
  if (trustedHops <= 0) return fallback
  const chain = (header ?? '').split(',').map((entry) => entry.trim()).filter(Boolean)
  if (chain.length === 0) return fallback
  return chain[Math.max(0, chain.length - trustedHops)]
}

/** The requesting client's IP: the CloudFront viewer when the origin secret matches, else the trusted proxy hops. */
export function clientIp(source: HeaderSource, options: ClientIpOptions = {}): string | undefined {
  const viewer = cloudFrontViewer(source, options.originSecret === undefined ? config.network.cloudFrontOriginSecret : options.originSecret)
  if (viewer) return viewer
  const trustedHops = options.trustedHops ?? config.network.trustedProxyHops
  const peer = options.peer ?? (source instanceof Request ? options.server?.requestIP(source)?.address : undefined)
  return forwardedClientIp(header(source, 'x-forwarded-for'), peer, trustedHops)
}
