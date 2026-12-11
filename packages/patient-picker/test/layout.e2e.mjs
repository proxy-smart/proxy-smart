// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// The built picker (dist/, backend mocked) must keep its submit button the pointer target at every width.
// Needs `bun run build:patient-picker:static` first; PICKER_SCREENSHOTS=<dir> saves a screenshot per case.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const DIST = fileURLToPath(new URL('../dist/', import.meta.url));
const SHOTS = process.env.PICKER_SCREENSHOTS;
const ORIGIN = 'http://picker.test';
const LAUNCH = 'session=s&code=c&aud=https%3A%2F%2Ffhir.test%2FR4';
const TOTAL = 14;
const PAGE = 10;

const VIEWPORTS = [
  { width: 1280, height: 720 },
  { width: 1920, height: 1080 },
  { width: 768, height: 1024 },
  { width: 390, height: 844 },
  { width: 320, height: 568 },
];

const FAMILIES = ['Adams', 'Berger', 'Chen', 'Dubois', 'Evans', 'Fischer', 'Garcia', 'Huber', 'Ito', 'User', 'Weber', 'Xu', 'Young', 'Zimmer'];

const patients = FAMILIES.map((family, i) => ({
  resourceType: 'Patient',
  id: family === 'User' ? 'test-patient' : `p-${family.toLowerCase()}`,
  name: [{ family, given: ['Test'] }],
  gender: ['male', 'female', 'other', 'unknown'][i % 4],
  birthDate: `19${50 + i}-06-15`,
}));

const encounters = Array.from({ length: 12 }, (_, i) => ({
  resourceType: 'Encounter',
  id: `enc-${i}`,
  status: i % 3 === 0 ? 'unknown' : 'finished',
  class: { code: 'AMB', display: 'ambulatory' },
  type: [{ text: `Visit ${i + 1}` }],
  period: { start: `2026-0${(i % 9) + 1}-10T09:00:00Z`, end: `2026-0${(i % 9) + 1}-10T10:00:00Z` },
  serviceProvider: { display: 'Example Clinic' },
}));

const bundle = (resources, total) => ({
  resourceType: 'Bundle',
  type: 'searchset',
  total,
  entry: resources.map((resource) => ({ resource })),
});

let browser;

before(async () => {
  assert.ok(existsSync(join(DIST, 'index.html')), `no build at ${DIST}; run bun run build:patient-picker:static`);
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
});

async function openPicker(viewport, query) {
  const page = await browser.newPage({ viewport });
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/auth/patient-search') {
      const offset = Number(url.searchParams.get('_offset') ?? 0);
      return route.fulfill({ json: bundle(patients.slice(offset, offset + PAGE), TOTAL) });
    }
    if (url.pathname === '/auth/encounter-search') return route.fulfill({ json: bundle(encounters, encounters.length) });
    if (url.pathname.startsWith('/patient-picker/')) {
      const rel = url.pathname.slice('/patient-picker/'.length) || 'index.html';
      const file = join(DIST, rel);
      if (existsSync(file)) return route.fulfill({ path: file });
    }
    return route.fulfill({ status: 404, json: { error: 'not_found' } });
  });
  await page.goto(`${ORIGIN}/patient-picker/?${LAUNCH}${query}`);
  return page;
}

/** What sits on top at the centre and inset corners of the element, when that is not the element itself. */
function coveredPoints(locator) {
  return locator.evaluate((el) => {
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    const inset = Math.min(4, r.width / 4, r.height / 4);
    const points = [
      [r.left + r.width / 2, r.top + r.height / 2],
      [r.left + inset, r.top + inset],
      [r.right - inset, r.top + inset],
      [r.left + inset, r.bottom - inset],
      [r.right - inset, r.bottom - inset],
    ];
    return points.flatMap(([x, y]) => {
      const hit = document.elementFromPoint(x, y);
      if (hit && el.contains(hit)) return [];
      const slot = hit?.getAttribute('data-slot');
      return [`(${Math.round(x)},${Math.round(y)}) ${hit?.tagName.toLowerCase() ?? 'nothing'}${slot ? `[${slot}]` : ''} "${hit?.textContent?.trim().slice(0, 40) ?? ''}"`];
    });
  });
}

async function assertReachable(page, testId, label) {
  const submit = page.getByTestId(testId);
  await submit.waitFor({ state: 'visible' });
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${label}.png`), fullPage: true });
  assert.deepEqual(await coveredPoints(submit), [], `${testId} is covered at ${label}`);
  await submit.click({ trial: true, timeout: 2000 });
}

for (const viewport of VIEWPORTS) {
  const size = `${viewport.width}x${viewport.height}`;

  test(`patient submit stays the pointer target at ${size}`, async () => {
    const page = await openPicker(viewport, '');
    try {
      await page.locator('[data-testid="patient-row"][data-resource-id="test-patient"]').click();
      await assertReachable(page, 'patient-picker-submit', `patient-${size}`);
    } finally {
      await page.close();
    }
  });

  test(`encounter submit stays the pointer target at ${size}`, async () => {
    const page = await openPicker(viewport, '&choose=encounter');
    try {
      await page.locator('[data-testid="encounter-row"]').last().click();
      await assertReachable(page, 'encounter-picker-submit', `encounter-${size}`);
    } finally {
      await page.close();
    }
  });
}
