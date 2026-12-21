import { describe, it, expect, mock, beforeEach } from 'bun:test'
import type { CallbackParams } from '@proxy-smart/auth'
import { makeLaunchSession } from '@proxy-smart/auth/testing'
import { fakeFetch } from './helpers/fake-fetch'
import { useTestEnv } from './helpers/test-env'

// The admin client is injected: mock.module does not reliably intercept it on Linux CI.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockClientsFind = mock((): Promise<any[]> => Promise.resolve([]))
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockClientsListSessions = mock((): Promise<any[]> => Promise.resolve([]))
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockUsersFindOne = mock((): Promise<any> => Promise.resolve(null))

const mockAdminClient = {
  accessToken: 'mock-admin-token',
  getAccessToken: () => Promise.resolve('mock-admin-token'),
  clients: {
    find: mockClientsFind,
    listSessions: mockClientsListSessions,
  },
  users: {
    findOne: mockUsersFindOne,
  },
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockAdminFactory = () => Promise.resolve(mockAdminClient as any)

const { autoResolvePatient } = await import('@/lib/kc-session-resolver')

// ── Test fixtures (matching beta state) ─────────────────────────────────
const KC_CLIENT_UUID = '3c6b3282-7f49-480d-84c6-a24c31e08710'
const SESSION_STATE = 'a1b2c3d4-5678-9012-3456-789012345678'
const USER_ID = '91b2868f-6efe-4806-8534-153a7600a74d'

const SESSION = {
  clientRedirectUri: 'https://beta.proxy-smart.com/apps/patient-portal/',
  clientState: 'abc123',
  clientId: 'patient-portal',
  scope: 'openid fhirUser launch/patient patient/*.read',
  needsPatientPicker: true,
}

function makeCallbackParams(overrides?: Partial<CallbackParams>): CallbackParams {
  return {
    state: 'session-key-uuid',
    code: 'auth-code-from-kc',
    session_state: SESSION_STATE,
    ...overrides,
  }
}

describe('kc-session-resolver: autoResolvePatient', () => {
  useTestEnv({
    KEYCLOAK_BASE_URL: 'http://keycloak:8080/auth',
    KEYCLOAK_REALM: 'proxy-smart',
    KEYCLOAK_ADMIN_CLIENT_ID: 'admin-service',
    KEYCLOAK_ADMIN_CLIENT_SECRET: 'admin-service-secret',
  })

  beforeEach(() => {
    mockClientsFind.mockClear()
    mockClientsListSessions.mockClear()
    mockUsersFindOne.mockClear()
    globalThis.fetch = fakeFetch(() => new Response('Not Found', { status: 404 }))

    // Default: client exists
    mockClientsFind.mockResolvedValue([{ id: KC_CLIENT_UUID, clientId: 'patient-portal' }])
    // Default: no sessions
    mockClientsListSessions.mockResolvedValue([])
    // Default: user not found
    mockUsersFindOne.mockResolvedValue(null)
  })

  it.serial('returns null when session_state is missing from params', async () => {
    const result = await autoResolvePatient(makeLaunchSession(SESSION), makeCallbackParams({ session_state: undefined }), mockAdminFactory)
    expect(result).toBeNull()
    // Admin client should not be called when there's no session_state
    expect(mockClientsFind).not.toHaveBeenCalled()
  })

  it.serial('returns null when OIDC client is not found in Keycloak', async () => {
    mockClientsFind.mockResolvedValue([])
    const result = await autoResolvePatient(makeLaunchSession(SESSION), makeCallbackParams(), mockAdminFactory)
    expect(result).toBeNull()
  })

  it.serial('returns null when no sessions exist for the client', async () => {
    mockClientsListSessions.mockResolvedValue([])
    const result = await autoResolvePatient(makeLaunchSession(SESSION), makeCallbackParams(), mockAdminFactory)
    expect(result).toBeNull()
  })

  it.serial('returns null when session_state does not match any session id', async () => {
    mockClientsListSessions.mockResolvedValue([
      { id: 'different-session-id', userId: 'some-user', username: 'other' },
    ])
    const result = await autoResolvePatient(makeLaunchSession(SESSION), makeCallbackParams(), mockAdminFactory)
    expect(result).toBeNull()
  })

  it.serial('returns null when user has fhirUser=Practitioner/* (not a patient)', async () => {
    mockClientsListSessions.mockResolvedValue([
      { id: SESSION_STATE, userId: USER_ID, username: 'doctor' },
    ])
    mockUsersFindOne.mockResolvedValue({
      id: USER_ID,
      username: 'doctor',
      attributes: { fhirUser: ['Practitioner/example-practitioner'] },
    })

    const result = await autoResolvePatient(makeLaunchSession(SESSION), makeCallbackParams(), mockAdminFactory)
    expect(result).toBeNull()
  })

  it.serial('resolves the patient of the signed-in user and keeps who it was on the session', async () => {
    mockClientsListSessions.mockResolvedValue([
      { id: 'different-session-id', userId: 'some-user' },
      { id: SESSION_STATE, userId: USER_ID },
    ])
    mockUsersFindOne.mockResolvedValue({ id: USER_ID, attributes: { fhirUser: ['Patient/example-patient'] } })

    const session = makeLaunchSession(SESSION)
    expect(await autoResolvePatient(session, makeCallbackParams(), mockAdminFactory)).toBe('example-patient')
    expect(mockUsersFindOne).toHaveBeenCalledWith({ id: USER_ID })
    expect(session).toMatchObject({ userSub: USER_ID, fhirUser: 'Patient/example-patient', fhirUserSub: USER_ID })
    expect(session.identityUnresolved).toBeFalsy()
  })

  it.serial('returns null when user has no fhirUser attribute at all', async () => {
    mockClientsListSessions.mockResolvedValue([
      { id: SESSION_STATE, userId: USER_ID, username: 'patient@example.com' },
    ])
    mockUsersFindOne.mockResolvedValue({
      id: USER_ID,
      username: 'patient@example.com',
      attributes: {},
    })

    const result = await autoResolvePatient(makeLaunchSession(SESSION), makeCallbackParams(), mockAdminFactory)
    expect(result).toBeNull()
  })

  it.serial('catches exceptions and returns null gracefully', async () => {
    mockClientsFind.mockRejectedValue(new Error('Connection refused'))
    const result = await autoResolvePatient(makeLaunchSession(SESSION), makeCallbackParams(), mockAdminFactory)
    expect(result).toBeNull()
  })

  it.serial('BUG: what if admin-service lacks realm-management roles (403 on listSessions)?', async () => {
    mockClientsListSessions.mockRejectedValue(
      Object.assign(new Error('Request failed with status code 403'), { response: { status: 403 } })
    )
    const result = await autoResolvePatient(makeLaunchSession(SESSION), makeCallbackParams(), mockAdminFactory)
    expect(result).toBeNull()
  })

  it.serial('BUG ROOT CAUSE: 403 on users.findOne when admin-service lacks view-users role', async () => {
    mockClientsListSessions.mockResolvedValue([
      { id: SESSION_STATE, userId: USER_ID, username: 'patient-user' },
    ])
    mockUsersFindOne.mockRejectedValue(
      Object.assign(new Error('Request failed with status code 403'), {
        response: { status: 403, data: { error: 'unknown_error' } },
      })
    )

    const result = await autoResolvePatient(makeLaunchSession(SESSION), makeCallbackParams(), mockAdminFactory)
    expect(result).toBeNull()
  })
})
