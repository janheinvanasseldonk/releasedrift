# Launch notes

Everything below comes from a real run. Review it again before using it in a launch post.

## Links

- GitHub repository: https://github.com/janheinvanasseldonk/releasedrift
- npm package: https://www.npmjs.com/package/releasedrift
- Demo recording: [demo.gif](demo.gif), rendered from `demo.tape` with VHS

## Pitch

A tripwire for CI runners and build machines that install GitHub release binaries: snapshot once, check on a schedule, and it stays quiet until an asset changes, a pinned hash disagrees with GitHub, or something was uploaded late in the last 30 days. Strengths worth quoting: it never runs the tools it checks, it only calls api.github.com, it does not flag CI bots uploading for a human author, and it says plainly that OK does not mean safe. For CI, commit a map and a snapshot and run `check --map-only` on a schedule; this repository does that in `.github/workflows/drift.yml`. Point people at a pinned version (`npx releasedrift@0.1.6`); releases are immutable and the npm package carries provenance.

## Local results (version 0.1.2)

- Machine and OS: Apple M1 Pro, macOS 26.3, Node 25
- Inventory size: 104 Homebrew formulae and casks (no Go or Cargo installs on this machine)
- GitHub releases found: 54 of 56 tools mapped to a GitHub repository (49 with assets, 5 without)
- Default run: 0 `MISMATCH`, 1 `DRIFTED`, 45 `UNPROTECTED`, 3 `OK`, 55 `UNKNOWN`
- `DRIFTED`: jpeg-turbo 3.2.1. Assets changed after publish; may be benign. Four `.deb.sig` signature files were uploaded by the release author five weeks after publication.
- `--strict` run: 7 `DRIFTED` (fmt 12.1.0, jpeg-turbo 3.2.1, libvmaf 3.2.1, lz4 1.10.0, lz4 1.11.1, tidy-html5 5.8.0, zstd 1.5.7). Assets changed after publish; may be benign. In each case the late assets have equal creation and update times, which fits a slow CI upload or a maintainer adding a build later. Nothing suggests compromise. The default run shows the six older ones as notes.
- `MISMATCH`: 0. Homebrew's pinned SHA-256 matched GitHub's digest for all 11 release assets where both were available.
- `UNKNOWN`: 55 (48 not mapped to a GitHub repository, 5 releases without assets, 2 without a release under any tag tried). With 0.1.1 the same machine had 68 `UNKNOWN`, 18 of them because the expected tag did not exist; the tag fallback in 0.1.2 brought that 18 down to 2.
- Mutable releases: 46 of the 49 releases with assets.
- False positives reviewed: in 0.1.0 development, 7 of 11 `DRIFTED` were only a bot uploading for a human author, so a different uploader no longer counts as drift on its own. In 0.1.2, late uploads older than 30 days became notes, which took the default run from 7 `DRIFTED` to 1.
- Cold full scan duration: median 6.2 s over ten runs (5.7 to 17.6 s)
- Warm full scan duration: median 8.2 s over ten runs (5.7 to 17.5 s); the slow runs were network stalls on the test machine
- Token mode and rate limit: authenticated with a `gh` token (5,000 requests per hour). A cold scan used 55 to 57 requests, a warm scan 0 to 3.

## Before launch

- [x] Review each reported drift before sharing it publicly.
- [x] Run `npm test` and `npm pack --dry-run` on the release commit.
- [x] Confirm every GitHub Action is pinned to a full commit SHA.
- [x] Add a GitHub remote and enable private vulnerability reporting.
- [x] Authenticate to npm, publish the package, and verify `npx releasedrift --help` from the registry.
- [x] Record `demo.tape` with VHS and inspect the output.
- [x] Add only real findings and timings to this file.
