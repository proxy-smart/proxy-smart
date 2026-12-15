// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

/** Transactional email through Resend (RESEND_API_KEY) or an SMTP server (SMTP_HOST); the sender is EMAIL_FROM, shared with Keycloak's SMTP. */

import { Resend } from 'resend'
import { createTransport, type Transporter } from 'nodemailer'
import { config, type SmtpServer } from '../config'
import { logger } from './logger'

export interface EmailSender {
  address: string
  name: string
  header: string
}

const NAMED_MAILBOX = /^(.*?)\s*<([^<>\s]+@[^<>\s]+)>$/

export function emailSender(): EmailSender {
  const from = config.email.from
  const named = NAMED_MAILBOX.exec(from)
  const address = named?.[2] ?? from
  const name = named?.[1]?.trim() || config.brand.name
  return { address, name, header: `${name} <${address}>` }
}

export const RESEND_SMTP_HOST = 'smtp.resend.com'

export type MailService = { kind: 'resend'; apiKey: string } | { kind: 'smtp'; server: SmtpServer }

/** Resend when its key is set, else the SMTP server, else none. */
export function mailService(): MailService | null {
  const apiKey = config.email.resendApiKey
  if (apiKey) return { kind: 'resend', apiKey }
  const server = config.email.smtp
  return server ? { kind: 'smtp', server } : null
}

export function isEmailConfigured(): boolean {
  return mailService() !== null
}

/** The SMTP server Keycloak sends a realm's email through; Resend is reached over its own SMTP endpoint. */
export function keycloakSmtpServer(service: MailService): SmtpServer {
  return service.kind === 'resend'
    ? { host: RESEND_SMTP_HOST, port: 465, implicitTls: true, user: 'resend', password: service.apiKey }
    : service.server
}

const resendClients = new Map<string, Resend>()
const smtpTransports = new Map<string, Transporter>()

function resendClient(apiKey: string): Resend {
  const existing = resendClients.get(apiKey)
  if (existing) return existing
  const client = new Resend(apiKey)
  resendClients.set(apiKey, client)
  return client
}

function smtpTransport(server: SmtpServer): Transporter {
  const key = JSON.stringify(server)
  const existing = smtpTransports.get(key)
  if (existing) return existing
  const transport = createTransport({
    host: server.host,
    port: server.port,
    secure: server.implicitTls,
    requireTLS: !server.implicitTls,
    ...(server.user ? { auth: { user: server.user, pass: server.password ?? '' } } : {}),
  })
  smtpTransports.set(key, transport)
  return transport
}

const recipientCount = (to: string | string[]): number => (Array.isArray(to) ? to.length : 1)

export interface SendEmailOptions {
  to: string | string[]
  subject: string
  html: string
  /** Plain-text fallback */
  text?: string
  from?: string
  replyTo?: string
}

async function deliver(service: MailService, opts: SendEmailOptions, to: string[], from: string): Promise<string | undefined> {
  if (service.kind === 'smtp') {
    const info = await smtpTransport(service.server).sendMail({ from, to, subject: opts.subject, html: opts.html, text: opts.text, replyTo: opts.replyTo })
    return info.messageId
  }
  const { data, error } = await resendClient(service.apiKey).emails.send({ from, to, subject: opts.subject, html: opts.html, text: opts.text, replyTo: opts.replyTo })
  if (error) throw new Error(error.message)
  return data?.id
}

/** Returns true on success, false if email is not configured or sending failed. */
export async function sendEmail(opts: SendEmailOptions): Promise<boolean> {
  const service = mailService()
  if (!service) {
    logger.server.debug('Email not configured (neither RESEND_API_KEY nor SMTP_HOST) — skipping send')
    return false
  }

  try {
    const id = await deliver(service, opts, Array.isArray(opts.to) ? opts.to : [opts.to], opts.from ?? emailSender().header)
    logger.server.info('Email sent', { id, via: service.kind, recipients: recipientCount(opts.to), subject: opts.subject })
    return true
  } catch (err) {
    logger.server.error('Failed to send email', { err, via: service.kind, recipients: recipientCount(opts.to), subject: opts.subject })
    return false
  }
}
