// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

import { describe, expect, it } from 'bun:test'
import { shareScopeRefusal } from '../src/lib/shl/mint-scope'

const scopes = (value: string) => value.split(' ')
const covers = (granted: string, share: Parameters<typeof shareScopeRefusal>[1] = {}) => shareScopeRefusal(scopes(granted), share) === null

describe('the scopes a share needs', () => {
  it('needs an unconstrained wildcard read and search for the whole record', () => {
    expect(covers('patient/*.rs')).toBe(true)
    expect(covers('patient/*.read')).toBe(true)
    expect(covers('user/*.rs')).toBe(true)
    expect(covers('patient/*.r')).toBe(false)
    expect(covers('patient/Observation.rs patient/Patient.rs')).toBe(false)
    expect(covers('patient/*.rs?category=laboratory')).toBe(false)
    expect(covers('openid fhirUser')).toBe(false)
  })

  it('needs ImagingStudy and Patient for one study', () => {
    const study = { studyInstanceUID: '1.2.3' }
    expect(covers('patient/ImagingStudy.rs patient/Patient.rs', study)).toBe(true)
    expect(covers('patient/*.rs', study)).toBe(true)
    expect(covers('patient/ImagingStudy.rs', study)).toBe(false)
    expect(covers('patient/ImagingStudy.r patient/Patient.rs', study)).toBe(false)
  })

  it('needs ImagingStudy create and update for a share that takes uploads', () => {
    const upload = { writeScope: { dicom: true } }
    expect(covers('patient/*.rs patient/ImagingStudy.cu', upload)).toBe(true)
    expect(covers('patient/*.read patient/*.write', upload)).toBe(true)
    expect(covers('patient/*.rs', upload)).toBe(false)
    expect(covers('patient/*.rs patient/ImagingStudy.c', upload)).toBe(false)
    expect(covers('patient/*.rs', { writeScope: { dicom: false } })).toBe(true)
  })
})
