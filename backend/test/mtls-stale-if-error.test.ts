// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it, setSystemTime } from 'bun:test'
import * as forge from 'node-forge'
import { MtlsStore, type MtlsConfig, type MtlsStorageBackend } from '../src/lib/mtls-store'
import { serverTls } from '../src/lib/mtls'

function selfSigned(): { cert: string; key: string } {
  const keys = forge.pki.rsa.generateKeyPair(1024)
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = '01'
  cert.validity.notBefore = new Date(Date.now() - 60_000)
  cert.validity.notAfter = new Date(Date.now() + 86_400_000)
  cert.setSubject([{ name: 'commonName', value: 'proxy-client' }])
  cert.setIssuer([{ name: 'commonName', value: 'proxy-client' }])
  cert.sign(keys.privateKey, forge.md.sha256.create())
  return { cert: forge.pki.certificateToPem(cert), key: forge.pki.privateKeyToPem(keys.privateKey) }
}

const b64 = (pem: string) => Buffer.from(pem).toString('base64')

/** Answers the first read, then fails every call like an unreachable database. */
function flakyStorage(config: MtlsConfig): MtlsStorageBackend & { reads: number } {
  const down = async (): Promise<never> => { throw new Error('connection refused') }
  const storage = {
    reads: 0,
    async get(): Promise<MtlsConfig | null> {
      storage.reads += 1
      if (storage.reads > 1) return down()
      return config
    },
    set: down,
    delete: down,
    list: down,
    listExpiringCertificates: down,
  }
  return storage
}

describe('mTLS settings while the database is unreachable', () => {
  it('keeps presenting the last known client certificate', async () => {
    const { cert, key } = selfSigned()
    const storage = flakyStorage({ serverId: 'hapi', enabled: true, clientCert: b64(cert), clientKey: b64(key), createdAt: 1, updatedAt: 1 })
    const store = new MtlsStore(storage)

    expect((await serverTls('hapi', store))?.cert).toBe(cert)
    setSystemTime(new Date(Date.now() + 60_000))
    try {
      expect((await serverTls('hapi', store))?.cert).toBe(cert)
      expect(storage.reads).toBe(2)
    } finally {
      setSystemTime()
    }
  })

  it('still fails when it never read the settings', async () => {
    const storage = flakyStorage({ serverId: 'hapi', enabled: true, createdAt: 1, updatedAt: 1 })
    storage.reads = 1
    await expect(new MtlsStore(storage).getConfig('hapi')).rejects.toThrow('connection refused')
  })
})
