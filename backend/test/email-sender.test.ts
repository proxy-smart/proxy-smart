// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { beforeEach, describe, expect, it, mock } from 'bun:test'
import type RealmRepresentation from '@keycloak/keycloak-admin-client/lib/defs/realmRepresentation'
import { fakeKcAdmin, mockKcAdminFactory } from './helpers/keycloak-admin'
import { overrideEnv, useTestEnv } from './helpers/test-env'

overrideEnv({ BASE_URL: 'https://api.buyer.example', BRAND_NAME: 'Buyer Health', KEYCLOAK_REALM: 'proxy-smart', EMAIL_FROM: undefined, RESEND_API_KEY: undefined, SMTP_HOST: undefined, SMTP_PORT: undefined, SMTP_USER: undefined, SMTP_PASSWORD: undefined })

const sent: { from: string }[] = []
mock.module('resend', () => ({
  Resend: class {
    emails = {
      send: async (message: { from: string }) => {
        sent.push(message)
        return { data: { id: 'sent-1' }, error: null }
      },
    }
  },
}))

const smtpSent: { from?: string; to?: string[] }[] = []
const transports: unknown[] = []
mock.module('nodemailer', () => {
  const createTransport = (options: unknown) => {
    transports.push(options)
    return {
      sendMail: async (message: { from?: string; to?: string[] }) => {
        smtpSent.push(message)
        return { messageId: 'smtp-1' }
      },
    }
  }
  return { createTransport, default: { createTransport } }
})

const { admin } = fakeKcAdmin()
let realm: RealmRepresentation = {}
const writes: RealmRepresentation[] = []
admin.realms.findOne = async () => realm
admin.realms.update = async (_query, patch) => { writes.push(patch) }
mockKcAdminFactory(async () => admin)

const { emailSender, isEmailConfigured, sendEmail } = await import('@/lib/email')
const { ensureKeycloakSmtp } = await import('@/init/realm-settings')

describe('emailSender', () => {
  describe('without EMAIL_FROM', () => {
    useTestEnv({ EMAIL_FROM: undefined })
    it.serial('sends as noreply at the deployment host, named after the brand', () => {
      expect(emailSender()).toEqual({ address: 'noreply@api.buyer.example', name: 'Buyer Health', header: 'Buyer Health <noreply@api.buyer.example>' })
    })
  })

  describe('with a named EMAIL_FROM', () => {
    useTestEnv({ EMAIL_FROM: 'Clinic Mail <mail@clinic.example>' })
    it.serial('uses its name and address', () => {
      expect(emailSender()).toEqual({ address: 'mail@clinic.example', name: 'Clinic Mail', header: 'Clinic Mail <mail@clinic.example>' })
    })
  })

  describe('with a bare EMAIL_FROM', () => {
    useTestEnv({ EMAIL_FROM: 'mail@clinic.example' })
    it.serial('names it after the brand', () => {
      expect(emailSender()).toEqual({ address: 'mail@clinic.example', name: 'Buyer Health', header: 'Buyer Health <mail@clinic.example>' })
    })
  })
})

describe('sendEmail', () => {
  useTestEnv({ RESEND_API_KEY: 're_test', EMAIL_FROM: undefined })
  it.serial('sends from the configured sender', async () => {
    sent.length = 0
    expect(await sendEmail({ to: 'patient@example.org', subject: 'Hi', html: '<p>Hi</p>' })).toBe(true)
    expect(sent.map((m) => m.from)).toEqual(['Buyer Health <noreply@api.buyer.example>'])
  })
})

describe('ensureKeycloakSmtp', () => {
  useTestEnv({ RESEND_API_KEY: 're_test', EMAIL_FROM: 'Clinic Mail <mail@clinic.example>' })
  beforeEach(() => { writes.length = 0 })

  it.serial('configures Resend SMTP with the configured sender', async () => {
    realm = {}
    await ensureKeycloakSmtp()
    expect(writes).toHaveLength(1)
    expect(writes[0]?.smtpServer).toMatchObject({
      host: 'smtp.resend.com',
      from: 'mail@clinic.example',
      fromDisplayName: 'Clinic Mail',
      replyTo: 'mail@clinic.example',
      password: 're_test',
    })
  })

  it.serial('moves a Resend realm whose sender differs to the configured sender', async () => {
    realm = { resetPasswordAllowed: true, smtpServer: { host: 'smtp.resend.dev', from: 'noreply@other.example', fromDisplayName: 'Other' } }
    await ensureKeycloakSmtp()
    expect(writes[0]?.smtpServer).toMatchObject({ host: 'smtp.resend.com', from: 'mail@clinic.example' })
  })

  it.serial('leaves a realm on the configured sender alone', async () => {
    realm = { resetPasswordAllowed: true, smtpServer: { host: 'smtp.resend.com', from: 'mail@clinic.example', fromDisplayName: 'Clinic Mail' } }
    await ensureKeycloakSmtp()
    expect(writes).toEqual([])
  })

  it.serial('leaves an operator SMTP server alone', async () => {
    realm = { resetPasswordAllowed: true, smtpServer: { host: 'smtp.hospital.example', from: 'it@hospital.example' } }
    await ensureKeycloakSmtp()
    expect(writes).toEqual([])
  })
})

const SES = { SMTP_HOST: 'email-smtp.us-east-1.amazonaws.com', SMTP_USER: 'AKIAEXAMPLE', SMTP_PASSWORD: 'smtp-secret', EMAIL_FROM: 'Clinic Mail <mail@clinic.example>' }

describe('sendEmail over SMTP', () => {
  useTestEnv({ ...SES, RESEND_API_KEY: undefined, SMTP_PORT: '587' })
  it.serial('sends through the configured SMTP server from the configured sender, requiring STARTTLS', async () => {
    smtpSent.length = 0
    expect(isEmailConfigured()).toBe(true)
    expect(await sendEmail({ to: 'owner@tenant.example', subject: 'Hi', html: '<p>Hi</p>' })).toBe(true)
    expect(transports[transports.length - 1]).toMatchObject({ host: SES.SMTP_HOST, port: 587, secure: false, requireTLS: true, auth: { user: SES.SMTP_USER, pass: SES.SMTP_PASSWORD } })
    expect(smtpSent.map((m) => m.from)).toEqual(['Clinic Mail <mail@clinic.example>'])
  })
})

describe('without any mail service', () => {
  useTestEnv({ RESEND_API_KEY: undefined, SMTP_HOST: undefined })
  it.serial('reports email as not configured and skips sending', async () => {
    expect(isEmailConfigured()).toBe(false)
    expect(await sendEmail({ to: 'owner@tenant.example', subject: 'Hi', html: '<p>Hi</p>' })).toBe(false)
  })
})

describe('ensureKeycloakSmtp with an SMTP server', () => {
  beforeEach(() => { writes.length = 0 })

  describe('on the submission port', () => {
    useTestEnv({ ...SES, RESEND_API_KEY: undefined, SMTP_PORT: undefined })
    it.serial('configures the realm with STARTTLS on 587, the credentials and the sender, and turns on password reset', async () => {
      realm = {}
      await ensureKeycloakSmtp()
      expect(writes[0]).toMatchObject({
        resetPasswordAllowed: true,
        smtpServer: { host: SES.SMTP_HOST, port: '587', starttls: 'true', ssl: 'false', auth: 'true', user: SES.SMTP_USER, password: SES.SMTP_PASSWORD, from: 'mail@clinic.example', fromDisplayName: 'Clinic Mail', replyTo: 'mail@clinic.example' },
      })
    })

    it.serial('replaces a realm server that differs from the configured one', async () => {
      realm = { resetPasswordAllowed: true, smtpServer: { host: 'smtp.hospital.example', port: '25', from: 'it@hospital.example' } }
      await ensureKeycloakSmtp()
      expect(writes[0]?.smtpServer).toMatchObject({ host: SES.SMTP_HOST, from: 'mail@clinic.example' })
    })

    it.serial('leaves a realm already on the configured server and sender alone', async () => {
      realm = { resetPasswordAllowed: true, smtpServer: { host: SES.SMTP_HOST, port: '587', from: 'mail@clinic.example', fromDisplayName: 'Clinic Mail', user: SES.SMTP_USER, password: '**********' } }
      await ensureKeycloakSmtp()
      expect(writes).toEqual([])
    })
  })

  describe('on the implicit TLS port', () => {
    useTestEnv({ ...SES, RESEND_API_KEY: undefined, SMTP_PORT: '465' })
    it.serial('uses TLS from the first byte', async () => {
      realm = {}
      await ensureKeycloakSmtp()
      expect(writes[0]?.smtpServer).toMatchObject({ port: '465', ssl: 'true', starttls: 'false' })
    })
  })

  describe('without credentials', () => {
    useTestEnv({ SMTP_HOST: 'relay.internal.example', SMTP_PORT: '25', SMTP_USER: undefined, SMTP_PASSWORD: undefined, RESEND_API_KEY: undefined, EMAIL_FROM: 'mail@clinic.example' })
    it.serial('configures an unauthenticated relay', async () => {
      realm = {}
      await ensureKeycloakSmtp()
      expect(writes[0]?.smtpServer).toMatchObject({ host: 'relay.internal.example', port: '25', auth: 'false' })
      expect(writes[0]?.smtpServer).not.toHaveProperty('password')
    })
  })
})
