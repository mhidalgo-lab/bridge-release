# bridge-release

The one release process of the bridge MCP servers, as reusable GitHub Actions workflows. Each server keeps a short
`release.yml` that calls it, so a release works the same way in every repository.

## Releasing a server

1. **Merge the version PR** (`chore(release): version packages`). It opens by itself when changesets, or shipped
   dependency updates, are waiting on `main`.
2. **Approve the `release` environment** on the run that the merge started.
3. **Approve the staged version on npmjs.com** with 2FA. The run is waiting for it.

The same run then creates the GitHub Release, pushes and signs the Docker image (amd64 and arm64) and lists the version
in the MCP Registry. The last job, **Verify every channel**, is green only when all four have the version.

### When a run is red

| What happened | What to do |
|---|---|
| The npm approval did not come within the hour | Approve it on npmjs.com, then *Re-run failed jobs* |
| A job failed after the npm approval | *Re-run failed jobs* |
| Anything else left the version incomplete, or the old run is gone | Run *Release* again on `main` |
| The version was rejected on npmjs.com | Run *Release* again on `main`: it is staged again |

Running *Release* again is always safe. Whatever is already published is skipped, and a version that is on npm but
missing elsewhere is finished from the commit named in its npm provenance, even if `main` has moved on. (The attestations
such a run adds name the newer commit of the run; the content is still that of the npm commit.)

## What a repository needs

```yaml
# .github/workflows/release.yml (npm's trusted publisher names this file)
name: Release
on:
  push:
    branches: [main, 'release/*'] # release/*: only if you ship backports
  workflow_dispatch:
permissions: {}
concurrency:
  group: release
  cancel-in-progress: false
jobs:
  release:
    uses: mhidalgo-lab/bridge-release/.github/workflows/release.yml@<commit> # <tag>
    permissions:
      contents: write
      pull-requests: write
      packages: write
      id-token: write
      attestations: write
      artifact-metadata: write
    with:
      package: example-bridge
      enabled: ${{ vars.XB_RELEASE_ENABLED == 'true' }}
```

- The published package in `apps/cli`, with the same name as the repository, and `server.json` at the root.
- `pnpm version-packages`: `changeset version`, plus whatever repeats the version.
- `pnpm release:check`: every check a release must pass. It must leave the build in place, ready to pack.
- `pnpm smoke:docker --image <tag>`: tests an existing local image.
- A Dockerfile (`docker/Dockerfile`, or the `dockerfile` input) whose build stages use
  `FROM --platform=$BUILDPLATFORM` and whose last stage only copies files.
- The environment `release` with a required reviewer, limited to `main` (and `release/*` for backports).
- npm: a trusted publisher for the repository, `release.yml` and the environment `release`, allowing only
  `npm stage publish`; publishing access set to "require 2FA and disallow tokens".
- The GHCR package public and writable by the repository's Actions.

Pull requests can call `build.yml`, which builds the package and the image exactly as a release does and needs only
`contents: read`.

## Backports

A fix for an older minor ships from a `release/x.y` branch with the same three actions. Create the branch from the
newest `vX.Y.*` tag, protect it like `main`, bring `release.yml` and the scripts it needs up to date with `main`, and
merge the fix with a patch changeset. The branch releases `x.y.*` only, and a backport never becomes the default:

- npm dist-tag `release-x.y`, never `latest`; the GitHub Release is not marked latest;
- image tags `X.Y.Z` and `X.Y`, never `latest`;
- not listed in the MCP Registry, which clients use to find the newest version.

## Verifying a release

The image is signed by this repository's workflow on behalf of the server's repository. Check both:

```sh
cosign verify ghcr.io/mhidalgo-lab/<server>:<version> \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/mhidalgo-lab/bridge-release/\.github/workflows/release\.yml@' \
  --certificate-github-workflow-repository mhidalgo-lab/<server>
gh attestation verify oci://ghcr.io/mhidalgo-lab/<server>:<version> --repo mhidalgo-lab/<server> \
  --signer-workflow mhidalgo-lab/bridge-release/.github/workflows/release.yml
```

The files of a GitHub Release verify the same way (`gh attestation verify <file> --repo ... --signer-workflow ...`).
Without `--signer-workflow` (or `--signer-repo mhidalgo-lab/bridge-release`), `gh` expects the server's own repository
to have signed and refuses. Add `--predicate-type https://cyclonedx.org/bom` for the SBOM of the image or the tarball.

## Changing the process

Change it here, tag a version, and Renovate updates the pinned commit in each server.
`node --test scripts/test/*.test.ts` runs the tests.
