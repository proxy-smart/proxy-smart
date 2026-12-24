# Version Management

Proxy Smart computes every release version at build time. The repository holds only the base version `X.Y.Z`, and no workflow commits a version, merges branches into each other or writes the changelog. A version is derived from the commit it is built from, so one commit always yields the same version and two commits never share one.

## Branch Flow

```
develop ──alpha──▶ standing PR ──merge──▶ test ──beta──▶ standing PR ──merge──▶ main ──RELEASE
```

| Branch | On push | Version | What it produces |
|---|---|---|---|
| `develop` | `release-alpha.yml` | `X.Y.Z-alpha.<YYYYMMDDHHmm>.<sha9>` | Tag and GitHub pre-release. Then merges the develop → test pull request |
| `test` | `release-beta.yml` | `X.Y.Z-beta.<YYYYMMDDHHmm>.<sha9>` | Tag, GitHub pre-release, `beta-<version>` images, the beta deployment |
| `main` | `release-production.yml` | `X.Y.Z-RELEASE.<YYYYMMDDHHmm>.<sha9>` | Tag, GitHub Release, npm packages as `X.Y.Z`, production images and the infrastructure version pull request |

`auto-pr.yml` keeps two standing pull requests open with the shared `max-network/.github` workflow: develop → test and test → main. Alpha Release merges the develop → test pull request after it has released the commit at the pull request's head, so test only ever receives a commit that passed Build & Test. A newer push to develop moves the head on, and that push's own Alpha Release merges it. The test → main pull request is merged by hand.

## The Version

`scripts/release-version.ts` prints the version of a commit:

```bash
bun scripts/release-version.ts alpha        # HEAD
bun scripts/release-version.ts RELEASE main # another ref
```

- **Base**: the latest production release (`v*-RELEASE.*` tag) with its patch bumped, unless `package.json` was set ahead of it. After `0.10.0` is released, the next builds are `0.10.1`.
- **Build number**: the commit time in UTC, `YYYYMMDDHHmm`, so re-running a build of the same commit gives the same version.
- **sha9**: the first nine characters of the commit the version is built from.
- A commit that already carries a tag of the stage keeps that version.

The Release Orchestrator's first job stamps the version and hands it to every later job: the tag, the GitHub Release, the images (as the `BUILD_VERSION` build argument, which the backend reports instead of `package.json`'s base and the docs show next to the logo, linked to the release notes) and the packages (`npm pkg set` in the workspace before `npm publish`). Nothing writes it back to the repository.

### One Version, One Commit

`.github/scripts/check-release-version.sh` runs before a tag, an image, a deployment or a package is written and refuses:

- **A version that other code already released.**
- **A version that a newer release of the same stage has overtaken.** Re-running an old run cannot publish after, or deploy over, the newer one. Re-run the newest release instead.

Re-running the newest release is safe: it computes the same version and finishes the steps that are missing.

## Bumping the Base Version

Patch releases need no bump. For a minor or major release, change the base in one commit on `develop`:

```bash
bun run version:bump:minor   # 0.10.0 -> 0.11.0
bun run version:bump:major   # 0.10.0 -> 1.0.0
bun run version:set 0.11.0   # a specific base
bun run version:check        # every lockstep manifest agrees
```

`scripts/version.js` writes every `package.json` except those with `"versionPolicy": "independent"` (the libraries the backend imports, which version on their own). A minor bump changes the API compatibility range the admin UI checks, so release an admin UI that accepts it before the production release goes out.

## Changelog

Add user-visible changes under `## [Unreleased]` in `CHANGELOG.md` in the same commit as the change. The notes of each GitHub Release are the `[Unreleased]` entries added since the previous release of that stage, or a summary of the commits when there are none. CI never edits `CHANGELOG.md`; the GitHub Releases are the per-version record.

## Hotfixes

A hotfix branches from `main` and is merged into `main` through a pull request, which builds a new `RELEASE` version from the merge commit. Merge `main` into `develop` afterwards so the fix is not lost on the next promotion. No manifest conflicts arise, since no branch carries a stamped version.

## Troubleshooting

- **`is already released from <commit>`**: the version names a different commit than the one being built, which only happens when a run is pointed at the wrong ref. Build from the commit the version names.
- **`is superseded`**: a newer release of the stage exists. Re-run the newest release instead.
- **The develop → test pull request did not merge**: its head was not the commit the last Alpha Release released, or that release failed. The next successful Alpha Release on develop merges it, or merge it by hand.
