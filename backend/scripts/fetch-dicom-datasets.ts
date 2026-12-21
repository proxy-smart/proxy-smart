#!/usr/bin/env bun
// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isRecord, optionalNumber, optionalString } from '@proxy-smart/guards'
import { dicomStudyUidsOf } from '../src/lib/dicom-uid'

export const SEED_DIR = resolve(import.meta.dir, '../../scripts/seed')

export interface DatasetStudy {
  imagingStudy: string
  dir: string
}

export interface Dataset {
  name: string
  version: string
  license: string
  url: string
  sha256: string
  root: string
  studies: DatasetStudy[]
}

export interface ExpectedStudy {
  studyInstanceUid: string
  seriesUids: Set<string>
  numberOfSeries: number
  numberOfInstances: number
}

export interface InstanceUids {
  study?: string
  series?: string
}

const UID_VALUE = /^[0-9.]+$/
const ASCII_UI = [0x55, 0x49]

function uidAt(buf: Uint8Array, at: number, length: number): string | undefined {
  if (length <= 0 || length > 64 || at + length > buf.length) return undefined
  const value = new TextDecoder().decode(buf.subarray(at, at + length)).replace(/[\0 ]+$/, '')
  return UID_VALUE.test(value) ? value : undefined
}

function readTagUid(buf: Uint8Array, element: number): string | undefined {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  for (let i = 132; i + 8 <= buf.length; i++) {
    if (view.getUint16(i, true) !== 0x0020 || view.getUint16(i + 2, true) !== element) continue
    const explicit = buf[i + 4] === ASCII_UI[0] && buf[i + 5] === ASCII_UI[1]
    const uid = explicit ? uidAt(buf, i + 8, view.getUint16(i + 6, true)) : uidAt(buf, i + 8, view.getUint32(i + 4, true))
    if (uid) return uid
  }
  return undefined
}

/** Study and Series Instance UIDs of a Part 10 file, explicit or implicit VR little endian. */
export function dicomInstanceUids(buf: Uint8Array): InstanceUids {
  if (new TextDecoder().decode(buf.subarray(128, 132)) !== 'DICM') return {}
  return { study: readTagUid(buf, 0x000d), series: readTagUid(buf, 0x000e) }
}

/** What the seed bundle's ImagingStudy declares about its DICOM study. */
export function expectedStudy(bundle: unknown, id: string): ExpectedStudy | undefined {
  const entries = isRecord(bundle) && Array.isArray(bundle.entry) ? bundle.entry : []
  const study = entries
    .map((entry) => (isRecord(entry) ? entry.resource : undefined))
    .find((resource) => isRecord(resource) && resource.resourceType === 'ImagingStudy' && resource.id === id)
  if (!isRecord(study)) return undefined
  const [studyInstanceUid] = dicomStudyUidsOf(study)
  const series = Array.isArray(study.series) ? study.series.filter(isRecord) : []
  if (!studyInstanceUid) return undefined
  return {
    studyInstanceUid,
    seriesUids: new Set(series.flatMap((s) => optionalString(s.uid) ?? [])),
    numberOfSeries: optionalNumber(study.numberOfSeries) ?? series.length,
    numberOfInstances: optionalNumber(study.numberOfInstances) ?? 0,
  }
}

/** Every way the instances differ from what the ImagingStudy declares; empty when they agree. */
export function studyMismatches(expected: ExpectedStudy, instances: InstanceUids[]): string[] {
  const problems: string[] = []
  const studies = new Set(instances.map((uids) => uids.study ?? 'unreadable'))
  const series = new Set(instances.map((uids) => uids.series ?? 'unreadable'))
  if (studies.size !== 1 || !studies.has(expected.studyInstanceUid)) {
    problems.push(`StudyInstanceUID ${[...studies].join(', ')} is not ${expected.studyInstanceUid}`)
  }
  if (instances.length !== expected.numberOfInstances) {
    problems.push(`${instances.length} instances, ImagingStudy declares ${expected.numberOfInstances}`)
  }
  if (series.size !== expected.numberOfSeries) {
    problems.push(`${series.size} series, ImagingStudy declares ${expected.numberOfSeries}`)
  }
  const undeclared = [...series].filter((uid) => expected.seriesUids.size > 0 && !expected.seriesUids.has(uid))
  if (undeclared.length > 0) problems.push(`series ${undeclared.join(', ')} not in the ImagingStudy`)
  return problems
}

export function dicomFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.dcm'))
    .map((entry) => join(entry.parentPath, entry.name))
}

function datasetStudy(value: unknown): DatasetStudy[] {
  const imagingStudy = isRecord(value) ? optionalString(value.imagingStudy) : undefined
  const dir = isRecord(value) ? optionalString(value.dir) : undefined
  return imagingStudy && dir ? [{ imagingStudy, dir }] : []
}

/** The pinned datasets in scripts/seed/dicom-datasets.json; an incomplete entry is left out. */
export function readDatasets(path = join(SEED_DIR, 'dicom-datasets.json')): Dataset[] {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  const entries = isRecord(parsed) && Array.isArray(parsed.datasets) ? parsed.datasets.filter(isRecord) : []
  return entries.flatMap((entry) => {
    const [name, version, license, url, sha256, root] = ['name', 'version', 'license', 'url', 'sha256', 'root'].map((key) => optionalString(entry[key]))
    const studies = Array.isArray(entry.studies) ? entry.studies.flatMap(datasetStudy) : []
    return name && version && license && url && sha256 && root ? [{ name, version, license, url, sha256, root, studies }] : []
  })
}

function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
}

async function cachedArchive(dataset: Dataset, cacheDir: string): Promise<string | undefined> {
  const archive = join(cacheDir, `${dataset.name}-${dataset.version}.zip`)
  if (existsSync(archive) && sha256Hex(readFileSync(archive)) === dataset.sha256) return archive
  const response = await fetch(dataset.url, { signal: AbortSignal.timeout(180_000) }).catch((error: unknown) => error)
  if (!(response instanceof Response) || !response.ok) {
    console.warn(`  ⚠️  ${dataset.name}: download unavailable (${response instanceof Response ? `HTTP ${response.status}` : String(response)})`)
    return undefined
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  const digest = sha256Hex(bytes)
  if (digest !== dataset.sha256) {
    console.warn(`  ⚠️  ${dataset.name}: sha256 ${digest} is not the pinned ${dataset.sha256}`)
    return undefined
  }
  mkdirSync(cacheDir, { recursive: true })
  await Bun.write(`${archive}.part`, bytes)
  renameSync(`${archive}.part`, archive)
  return archive
}

function stageStudy(extracted: string, dataset: Dataset, study: DatasetStudy, bundle: unknown, outDir: string): boolean {
  const expected = expectedStudy(bundle, study.imagingStudy)
  const source = join(extracted, dataset.root, study.dir)
  if (!expected || !existsSync(source)) {
    console.warn(`  ⚠️  ImagingStudy/${study.imagingStudy}: ${expected ? `${study.dir} is not in the archive` : 'not in the seed bundle'}`)
    return false
  }
  const files = dicomFiles(source)
  const problems = studyMismatches(expected, files.map((file) => dicomInstanceUids(readFileSync(file))))
  if (problems.length > 0) {
    console.warn(`  ⚠️  ImagingStudy/${study.imagingStudy}: ${problems.join('; ')}`)
    return false
  }
  const target = join(outDir, dataset.name, study.imagingStudy)
  rmSync(target, { recursive: true, force: true })
  mkdirSync(join(outDir, dataset.name), { recursive: true })
  renameSync(source, target)
  console.log(`  ✅ ImagingStudy/${study.imagingStudy}: ${files.length} instance(s) staged`)
  return true
}

function stageDataset(archive: string, dataset: Dataset, bundle: unknown, outDir: string): number {
  const scratch = mkdtempSync(join(tmpdir(), 'dicom-seed-'))
  try {
    const unzip = spawnSync('unzip', ['-q', '-o', archive, '-d', scratch], { stdio: 'inherit' })
    if (unzip.error || unzip.status !== 0) {
      console.warn(`  ⚠️  ${dataset.name}: could not extract (${unzip.error?.message ?? `unzip exited ${unzip.status}`})`)
      return 0
    }
    return dataset.studies.filter((study) => stageStudy(scratch, dataset, study, bundle, outDir)).length
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function main(outDir: string, cacheDir: string): Promise<void> {
  const bundle: unknown = JSON.parse(readFileSync(join(SEED_DIR, 'fhir-seed-bundle.json'), 'utf8'))
  for (const dataset of readDatasets()) {
    console.log(`🏥 Fetching ${dataset.name} ${dataset.version} (${dataset.license})...`)
    const archive = await cachedArchive(dataset, cacheDir)
    if (!archive) continue
    const staged = stageDataset(archive, dataset, bundle, outDir)
    console.log(`📊 ${dataset.name}: ${staged}/${dataset.studies.length} studies staged in ${outDir}`)
  }
}

if (import.meta.main) {
  const [outDir, cacheDir] = process.argv.slice(2)
  if (!outDir) {
    console.error('Usage: bun backend/scripts/fetch-dicom-datasets.ts <out-dir> [cache-dir]')
    process.exit(2)
  }
  await main(resolve(outDir), resolve(cacheDir ?? join(tmpdir(), 'proxy-smart-dicom-datasets')))
}
