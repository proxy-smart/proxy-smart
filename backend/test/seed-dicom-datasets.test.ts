// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isRecord } from '@proxy-smart/guards'
import { dicomFiles, dicomInstanceUids, expectedStudy, readDatasets, SEED_DIR, studyMismatches } from '../scripts/fetch-dicom-datasets'

const bundle: unknown = JSON.parse(readFileSync(join(SEED_DIR, 'fhir-seed-bundle.json'), 'utf8'))
const resources = (isRecord(bundle) && Array.isArray(bundle.entry) ? bundle.entry : [])
  .flatMap((entry) => (isRecord(entry) && isRecord(entry.resource) ? [entry.resource] : []))
const ids = new Set(resources.map((resource) => `${String(resource.resourceType)}/${String(resource.id)}`))
const imagingStudy = (id: string) => resources.find((resource) => resource.resourceType === 'ImagingStudy' && resource.id === id)

function references(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(references)
  if (!isRecord(value)) return []
  return Object.entries(value).flatMap(([key, child]) =>
    key === 'reference' && typeof child === 'string' ? [child] : references(child))
}

describe('seeded DICOM studies', () => {
  const datasets = readDatasets()

  it('pins every dataset to a checksum and names at least one study', () => {
    expect(datasets.length).toBeGreaterThan(0)
    for (const dataset of datasets) {
      expect(dataset.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(dataset.studies.length).toBeGreaterThan(0)
    }
  })

  it.each(datasets.flatMap((dataset) => dataset.studies))('ImagingStudy/$imagingStudy is seeded on the default PACS for a seeded patient', ({ imagingStudy: id }) => {
    const study = imagingStudy(id)
    expect(expectedStudy(bundle, id)?.studyInstanceUid).toMatch(/^[0-9.]+$/)
    expect(references(study?.endpoint)).toEqual(['Endpoint/env-default'])
    expect(references(study?.subject).every((ref) => ref.startsWith('Patient/') && ids.has(ref))).toBe(true)
  })

  it('verifies the vendored CT against ImagingStudy/max-ct-chest from its DICOM header', () => {
    const expected = expectedStudy(bundle, 'max-ct-chest')
    const instances = dicomFiles(join(SEED_DIR, 'dicom')).map((file) => dicomInstanceUids(readFileSync(file)))
    expect(expected).toBeDefined()
    if (expected) expect(studyMismatches(expected, instances)).toEqual([])
  })

  it('refuses instances whose header names another study', () => {
    const instances = dicomFiles(join(SEED_DIR, 'dicom')).map((file) => dicomInstanceUids(readFileSync(file)))
    const other = expectedStudy(bundle, 'syn-sam-chest-pa-2025')
    expect(other).toBeDefined()
    if (other) expect(studyMismatches(other, instances)).not.toEqual([])
  })

  it('reads nothing from a file without the DICM preamble', () => {
    expect(dicomInstanceUids(new Uint8Array(256))).toEqual({})
  })
})

describe('FHIR seed bundle', () => {
  it('resolves every relative reference inside the bundle, as HAPI enforces on write', () => {
    const dangling = references(bundle)
      .filter((ref) => /^[A-Z][A-Za-z]+\/[A-Za-z0-9.-]+$/.test(ref))
      .filter((ref) => !ids.has(ref))
    expect(dangling).toEqual([])
  })
})
