import { describe, it, expect } from 'bun:test'
import { buildAuthorizationServerMetadata, buildOpenIdConfiguration } from '../src/lib/oidc-discovery'

describe('CIMD support follows the proxy, not Keycloak', () => {
  const KEYCLOAK_CLAIMS_CIMD = { issuer: 'http://keycloak/realms/test', client_id_metadata_document_supported: true }
  const BASE = 'https://proxy.example.com'

  it('advertises CIMD on both documents once the proxy trusts a domain', () => {
    const capabilities = { clientIdMetadataDocuments: true }
    expect(buildOpenIdConfiguration({ issuer: 'http://keycloak/realms/test' }, BASE, BASE, capabilities).client_id_metadata_document_supported).toBe(true)
    expect(buildAuthorizationServerMetadata({ issuer: 'http://keycloak/realms/test' }, BASE, BASE, capabilities).client_id_metadata_document_supported).toBe(true)
  })

  it("drops Keycloak's own claim while the proxy trusts none", () => {
    const capabilities = { clientIdMetadataDocuments: false }
    expect(buildOpenIdConfiguration(KEYCLOAK_CLAIMS_CIMD, BASE, BASE, capabilities).client_id_metadata_document_supported).toBeUndefined()
    expect(buildAuthorizationServerMetadata(KEYCLOAK_CLAIMS_CIMD, BASE, BASE, capabilities).client_id_metadata_document_supported).toBeUndefined()
  })
})
