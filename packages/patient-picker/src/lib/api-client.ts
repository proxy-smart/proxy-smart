import { bundleResources, safeFetch } from "@max-health-inc/shared-ui"
import { getPickerParams } from "./picker-params"
import type { Bundle, Encounter, FhirResource, Patient } from "fhir/r4"

export type { Patient, Encounter }

export type ResourceBundle = Bundle<FhirResource>

// ── Response parsing ────────────────────────────────────────────────────────

const UNEXPECTED_RESPONSE = "Unexpected response from the server"

function isResourceBundle(body: unknown): body is ResourceBundle {
  return typeof body === "object" && body !== null && "resourceType" in body && body.resourceType === "Bundle"
}

function parseBundle(body: unknown): ResourceBundle {
  if (!isResourceBundle(body)) throw new Error(UNEXPECTED_RESPONSE)
  return body
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

/** A backend picker endpoint, keyed by the launch session this page was opened with. */
function sessionUrl(path: string, params: Record<string, string | number> = {}): string {
  const url = new URL(path, window.location.origin)
  url.searchParams.set("session", getPickerParams()?.session ?? "")
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, String(value))
  }
  return url.href
}

export function resourcesOfType<T extends FhirResource["resourceType"]>(
  bundle: ResourceBundle,
  resourceType: T,
): Extract<FhirResource, { resourceType: T }>[] {
  return bundleResources(bundle).filter((resource) => isResourceOfType(resource, resourceType))
}

function isResourceOfType<T extends FhirResource["resourceType"]>(
  resource: FhirResource,
  resourceType: T,
): resource is Extract<FhirResource, { resourceType: T }> {
  return resource.resourceType === resourceType
}

// ── Patient Search API ──────────────────────────────────────────────────────

/** Patients a search found; `complete` when the answer accounts for every match, which it does not once some were left out. */
export interface PatientMatches {
  patients: Patient[]
  complete: boolean
}

export async function searchPatients(query: string, count = 20): Promise<PatientMatches> {
  const bundle = await safeFetch(sessionUrl("/auth/patient-search", { name: query, _count: count }), parseBundle)
  return { patients: resourcesOfType(bundle, "Patient"), complete: bundle.total !== undefined }
}

export async function listPatients(offset: number, count = 10): Promise<ResourceBundle> {
  return safeFetch(sessionUrl("/auth/patient-search", { _count: count, _offset: offset, _sort: "family" }), parseBundle)
}

// ── Encounter Search API ────────────────────────────────────────────────────

/** The selected patient's encounters, newest first. The backend decides whose; nothing here names a patient. */
export async function listEncounters(): Promise<Encounter[]> {
  const bundle = await safeFetch(sessionUrl("/auth/encounter-search"), parseBundle)
  return resourcesOfType(bundle, "Encounter")
}

// ── Brand Context API ─────────────────────────────────────────────────────

interface BrandContext {
  primaryColor: string | null
  accentColor: string | null
  /** Where the practitioner asks a patient for access; null when no consent app is configured. */
  consentAppUrl: string | null
}

/** Best-effort brand colour for this launch; theming is optional, so a failure returns null. */
export async function fetchBrandContext(): Promise<BrandContext | null> {
  if (!getPickerParams()?.session) return null
  try {
    const res = await fetch(sessionUrl("/auth/brand-context"))
    if (!res.ok) return null
    const body: unknown = await res.json()
    if (typeof body !== "object" || body === null) return null
    return {
      primaryColor: "primaryColor" in body ? nullableString(body.primaryColor) : null,
      accentColor: "accentColor" in body ? nullableString(body.accentColor) : null,
      consentAppUrl: "consentAppUrl" in body ? nullableString(body.consentAppUrl) : null,
    }
  } catch {
    return null
  }
}

// ── Selection submissions ───────────────────────────────────────────────────

function parseRedirectUrl(body: unknown): string {
  if (typeof body !== "object" || body === null || !("redirect_url" in body) || typeof body.redirect_url !== "string") {
    throw new Error(UNEXPECTED_RESPONSE)
  }
  return body.redirect_url
}

function submitSelection(path: string, fields: Record<string, string>): Promise<string> {
  return safeFetch(path, parseRedirectUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(fields),
  })
}

export function submitPatientSelection(session: string, code: string, patientId: string): Promise<string> {
  return submitSelection("/auth/patient-select", { session, code, patient: patientId })
}

/** `null` proceeds without an encounter, which the backend accepts only when it offered none. */
export function submitEncounterSelection(session: string, code: string, encounterId: string | null): Promise<string> {
  return submitSelection("/auth/encounter-select", { session, code, ...(encounterId ? { encounter: encounterId } : {}) })
}

// ── Identity Select API ─────────────────────────────────────────────────────

/** One identity the signed-in human may act as for this launch. */
export interface Identity {
  reference: string
  resourceType: string
}

function isIdentity(value: unknown): value is Identity {
  return typeof value === "object" && value !== null
    && "reference" in value && typeof value.reference === "string"
    && "resourceType" in value && typeof value.resourceType === "string"
}

function parseIdentities(body: unknown): Identity[] {
  if (typeof body !== "object" || body === null || !("identities" in body) || !Array.isArray(body.identities)) {
    throw new Error(UNEXPECTED_RESPONSE)
  }
  const identities: unknown[] = body.identities
  return identities.filter(isIdentity)
}

/** The identities this launch offered. Not searchable: the session already holds them. */
export function fetchIdentityOptions(): Promise<Identity[]> {
  return safeFetch(sessionUrl("/auth/identity-options"), parseIdentities)
}

export function submitIdentitySelection(session: string, code: string, reference: string): Promise<string> {
  return submitSelection("/auth/identity-select", { session, code, identity: reference })
}
