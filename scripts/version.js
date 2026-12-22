#!/usr/bin/env node
// SPDX-FileCopyrightText: Max Health Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial

// The base X.Y.Z of every lockstep manifest. Release versions are stamped at build time by
// scripts/release-version.ts and never written here (docs/tutorials/version-management.md).

import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

// A manifest with `"versionPolicy": "independent"` keeps its own version (auth libraries, site-kit…).
const INDEPENDENT = 'independent';

/** Tracked manifests only, root first. */
function getPackagePaths() {
  const listed = execFileSync('git', ['ls-files', '-z', '--', 'package.json', '**/package.json'], { encoding: 'utf8' });
  const files = listed.split('\0').filter((file) => file && fs.existsSync(file)).map((file) => path.normalize(file));
  return ['package.json', ...files.filter((file) => file !== 'package.json')];
}

/** Writes `newVersion` into every lockstep manifest whose bytes would change. */
function updateVersion(newVersion) {
  console.log(`Updating all packages to version: ${newVersion}`);

  for (const packagePath of getPackagePaths()) {
    const raw = fs.readFileSync(packagePath, 'utf8');
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const packageContent = JSON.parse(raw);
    if (packageContent.versionPolicy === INDEPENDENT) {
      console.log(`~ Independent ${packagePath} (${packageContent.version})`);
      continue;
    }
    packageContent.version = newVersion;
    const output = JSON.stringify(packageContent, null, 2).replace(/\n/g, eol) + eol;
    if (output === raw) {
      console.log(`= Unchanged ${packagePath}`);
      continue;
    }
    fs.writeFileSync(packagePath, output);
    console.log(`✓ Updated ${packagePath}`);
  }
}

function getCurrentVersion() {
  return JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
}

function getBaseVersion(version) {
  return version.replace(/-.*$/, '');
}

function incrementVersion(version, type = 'patch') {
  const [major, minor, patch] = getBaseVersion(version).split('.').map(Number);
  switch (type) {
    case 'major':
      return `${major + 1}.0.0`;
    case 'minor':
      return `${major}.${minor + 1}.0`;
    default:
      return `${major}.${minor}.${patch + 1}`;
  }
}

function checkConsistency() {
  const rootVersion = getCurrentVersion();
  let isConsistent = true;
  console.log(`Checking version consistency (root: ${rootVersion})`);

  for (const packagePath of getPackagePaths().slice(1)) {
    const packageContent = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    if (packageContent.versionPolicy === INDEPENDENT) {
      console.log(`~ ${packagePath}: ${packageContent.version} (independent)`);
    } else if (packageContent.version !== rootVersion) {
      console.log(`❌ ${packagePath}: ${packageContent.version} (expected: ${rootVersion})`);
      isConsistent = false;
    } else {
      console.log(`✓ ${packagePath}: ${packageContent.version}`);
    }
  }
  return isConsistent;
}

const [command, arg] = process.argv.slice(2);

if (command === 'sync') {
  updateVersion(getCurrentVersion());
} else if (command === 'bump') {
  updateVersion(incrementVersion(getCurrentVersion(), arg));
} else if (command === 'set') {
  if (!arg) {
    console.error('Please provide a version number');
    process.exit(1);
  }
  updateVersion(arg);
} else if (command === 'check') {
  if (!checkConsistency()) {
    console.log('\n❌ Version inconsistency detected. Run "node scripts/version.js sync" to fix.');
    process.exit(1);
  }
  console.log('\n✅ All versions are consistent!');
} else if (command === 'base') {
  console.log(getBaseVersion(getCurrentVersion()));
} else {
  console.log('Usage:');
  console.log('  node scripts/version.js sync                  - Sync all lockstep packages to the root version');
  console.log('  node scripts/version.js bump [major|minor|patch] - Bump the base version (default: patch)');
  console.log('  node scripts/version.js set <version>         - Set a specific base version');
  console.log('  node scripts/version.js check                 - Check version consistency');
  console.log('  node scripts/version.js base                  - Print the base version');
}
