# releasedrift

A GitHub release asset can be replaced after it is published, with the same tag and the same download URL. In October 2026 that happened to `ovhcloud-cli`, and the release's own `checksums.txt` was swapped too ([details](#why-this-exists)). `releasedrift` is a tripwire for machines that install release binaries: it records the releases behind your tools and fails when one of their assets changes.

![releasedrift checking five manually mapped releases, saving a snapshot, then explaining one result](https://raw.githubusercontent.com/janheinvanasseldonk/releasedrift/main/demo.gif)

```sh
npx releasedrift@0.1.14
```

The first run finds tools installed with Homebrew, Go, Cargo, pipx and Scoop, checks their GitHub releases, and offers to save the result as a snapshot. After that, `releasedrift check` exits 1 when a release file you installed has changed, or the release was deleted, since the snapshot. Run it on a schedule: from cron or launchd on a machine, or [in CI](#use-in-ci).

## Verdicts

| Verdict | Meaning |
| --- | --- |
| `DRIFTED` | An asset changed since your local snapshot, a release in your snapshot was deleted, or, for a release that is not in your snapshot, an asset was uploaded or updated more than 10 minutes after publication within the last 30 days. Only changes to files you could have installed count; see [What counts as yours](#what-counts-as-yours). Each signal and the overall verdict carry a confidence level. |
| `MISMATCH` | A Homebrew or Scoop SHA-256 for the same `releases/download` asset URL differs from GitHub's current asset digest. Source archives are never used for this comparison. |
| `CHANGED` | Release files changed, but not ones you installed: the tool was built from source, only files for another OS or CPU changed, or new files were added next to the existing ones. It is a warning and does not change the exit code; `--strict` counts it as `DRIFTED`. |
| `UNPROTECTED` | GitHub reports that the release is mutable. No release attestation was verified by this tool. |
| `OK` | GitHub reports that the release is immutable and the available timestamps show no recent drift. This does not verify its attestation or the bytes installed on your machine. |
| `UNKNOWN` | The GitHub repository, release, or required metadata could not be checked. The reason is printed. |

The default 10 minute window is configurable with `--grace 30m`. Use `--explain TOOL` for a detailed account of one tool's source, signals, checked fields, and gaps. Use `--json` for machine-readable results. Exit code 0 means no drift or mismatch was detected among the results, 1 means `DRIFTED` or `MISMATCH`, and 2 means an operational error or incomplete API check, including a map entry with no matching GitHub release. `CHANGED` entries, and `UNKNOWN` entries caused by an unmapped tool or a release that is not in your snapshot, do not by themselves change the exit code.

## Use it on a machine

```sh
npx releasedrift@0.1.14 snapshot        # save a baseline
npx releasedrift@0.1.14 check           # compare with it; exit 1 on drift
npx releasedrift@0.1.14 --explain fd    # evidence for one tool
```

`watch --interval 1h` repeats the check and stops at the first drift. Release binaries you install by hand can be added to `./releasedrift.yml` as `name: owner/repo@tag`.

## Use in CI

Commit a map of the release binaries your build downloads and a snapshot of them, then check on a schedule. The job fails when an asset changes.

```yaml
# .github/releasedrift/map.yml
gh: cli/cli@v2.108.0
ripgrep: BurntSushi/ripgrep@15.1.0
```

Despite the `.yml` name, the map is not YAML: each line is `name: owner/repo@tag`, and quoted values and lists are rejected.

```sh
npx releasedrift@0.1.14 snapshot --map-only --map .github/releasedrift/map.yml --ledger .github/releasedrift/ledger.json
git add .github/releasedrift
```

```yaml
# .github/workflows/drift.yml
on:
  schedule:
    - cron: '17 6 * * *'
  workflow_dispatch:
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0
        with:
          node-version: '24'
      - name: Check releases against the snapshot
        env:
          GITHUB_TOKEN: ${{ github.token }}
        run: >
          npx --yes releasedrift@0.1.14 check
          --map-only --map .github/releasedrift/map.yml
          --ledger .github/releasedrift/ledger.json
```

This repository runs the same check in its own [workflow](.github/workflows/drift.yml) against its [map](.github/releasedrift/map.yml); it runs from a temporary directory only because npx would otherwise pick up the local package of the same name. `--map-only` skips Homebrew, Go, Cargo, pipx and Scoop, so the result does not depend on what the runner has installed. When you bump a version in the map on purpose, run `snapshot` again and commit the new ledger. If the file given with `--ledger` does not exist, `check` exits 2 rather than running without a baseline, so a typo or a ledger that never got committed fails the job. The same goes for a ledger with no releases in it, and for a map entry whose repository or tag does not exist on GitHub.

The committed ledger is what the check trusts, so a pull request that edits it can quietly accept a swapped file. Require a review on it, for example with a `CODEOWNERS` line such as `.github/releasedrift/ @your-name` and branch protection.

### When an asset really was re-uploaded

Maintainers sometimes fix a broken binary under the same tag. After checking the change with `--explain TOOL`, accept the new state for that tool only:

```sh
npx releasedrift@0.1.14 snapshot --only TOOL --map-only --map .github/releasedrift/map.yml --ledger .github/releasedrift/ledger.json
git commit -am "Accept re-uploaded TOOL assets"
```

Every other release keeps its old baseline. Because the ledger is committed, the git history records who accepted which change and when.

### JSON output

`--json` prints an array with one object per tool. These fields are stable: `tool.name`, `tool.version`, `tool.source` (`owner`, `repo`), `tag`, `verdict`, `confidence`, `reasons`, `checked`, `unchecked`, `signals` and, when there is a snapshot, `snapshot` (`covered` or `missing`). `tool.evidence.install` is `binary` or `source` (see [What counts as yours](#what-counts-as-yours)). Each signal has `kind`, `asset`, `detail` and `confidence`; `kind` is one of `snapshot-change`, `release-deleted`, `late-update`, `homebrew-mismatch`, `scoop-mismatch` or `different-uploader`. A signal that does not count towards the verdict has `informational: true`, and `scope` says why: `built-from-source`, `other-platform`, `added-file`, `metadata-only` or `in-snapshot` (a late upload that was already there when you saved the snapshot). A `snapshot-change` signal also has `change`:

```json
{
  "asset": "tool.tar.gz",
  "type": "replaced",
  "fields": ["digest", "id", "created_at", "updated_at"],
  "snapshot_at": "2026-12-01T09:00:00.000Z",
  "before": { "id": 17, "digest": "sha256:aaaa…", "created_at": "…", "updated_at": "…" },
  "after": { "id": 52, "digest": "sha256:bbbb…", "created_at": "…", "updated_at": "…" }
}
```

`type` is `replaced` (new upload or new digest under the same name), `modified` (metadata only), `removed` or `added`. To open an issue when the scheduled check finds drift, add a step after the check:

```yaml
      - name: Open an issue on drift
        if: failure()
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          npx --yes releasedrift@0.1.14 check --json --map-only --map .github/releasedrift/map.yml \
            --ledger .github/releasedrift/ledger.json > drift.json || true
          jq -r '.[] | select(.verdict == "DRIFTED" or .verdict == "MISMATCH") | "- \(.tool.name) \(.tool.version): \(.reasons[0])"' drift.json > body.md
          gh issue create --title "Release drift detected" --body-file body.md
```

The job needs `issues: write` permission for that step.

## Trusting releasedrift itself

- Pin a version, as in the examples above. `npx releasedrift` without a version can run an older copy cached on your machine, or a newer release you have not reviewed.
- Every GitHub release of `releasedrift` is [immutable](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases); check one with `gh release verify v0.1.14 -R janheinvanasseldonk/releasedrift`.
- Since 0.1.1 the npm package is published from GitHub Actions with [trusted publishing](https://docs.npmjs.com/trusted-publishers) and signed provenance that links it to the release commit. After installing, `npm audit signatures` checks it.
- It has no runtime dependencies, never runs the tools it checks, and only talks to `api.github.com`.

Node 20 or newer is required. Authentication uses `GITHUB_TOKEN` first, then `gh auth token --hostname github.com --no-refresh`, then anonymous access. GitHub limits unauthenticated REST API use to [60 requests per hour](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api). A machine with a few dozen Homebrew packages can use that up in one scan, so without a token `releasedrift` says so before it starts. `watch` keeps going after an incomplete check and, after a rate limit, waits until it resets.

## Why this exists

On 19 October 2026, assets on five existing releases of `ovh/ovhcloud-cli` (v0.11.0 to v0.15.0) were replaced with malicious builds for about an hour and a half ([OVHcloud advisory](https://github.com/ovh/ovhcloud-cli/security/advisories/GHSA-862f-55f5-vmvw)). According to the [reporter's issue](https://github.com/ovh/ovhcloud-cli/issues/300) and [StepSecurity's analysis](https://www.stepsecurity.io/blog/ovhcloud-cli-github-release-swap-glassworm), `checksums.txt` was replaced too on some of those releases, so a hash file from the same release page matched the swapped files and proved nothing.

The swap was noticed because one user's CI pinned the SHA-256 of an archive outside the release, and that check started failing. StepSecurity also reports that the Homebrew cask still pinned the checksums from the original release, so it no longer matched the swapped assets. A pinned hash that disagrees with GitHub's current asset is the kind of difference the `MISMATCH` verdict looks for.

OVHcloud's advisory says the repository was not configured for release immutability. GitHub's [immutable releases](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/establish-provenance-and-integrity/prevent-release-changes) setting would block this kind of swap, but it "will only apply to future releases", so releases published before it was enabled can still change. In the scan described under [Example result](#example-result), 46 of the 49 releases checked were still mutable.

`releasedrift` checks the releases behind the tools on a machine and points out metadata that suggests assets changed after publish. Run on a schedule against a saved snapshot, it may help you notice a case like this sooner. It cannot prevent one, and much of what it reports has a benign explanation.

## How it works

### Late uploads and confidence

Late uploads that happened more than 30 days ago are shown as notes rather than `DRIFTED`. They are common and usually benign, such as a Windows build or a signature file added days after the release, and flagging them on every run teaches people to ignore the output. The notes stay visible in `--explain` and `--json`. Change the window with `--recent 90d`, or use `--strict` to count every late upload as drift, as versions before 0.1.2 did. Without a snapshot, the default can miss an asset swapped more than 30 days before your first scan, unless a Homebrew pin catches it as `MISMATCH`; use `--strict` for a one-off audit of old releases.

Once a release is in your snapshot, the comparison with the snapshot decides instead: a late upload that was already there when you saved it is a note, however recent, and only files replaced or removed since then are `DRIFTED`. So look at any `DRIFTED` result before you save a snapshot over it. `--strict` still counts every late upload.

High confidence drift means a saved snapshot changed, an asset was updated more than a day after publication, or late timing and a different human uploader occurred together. Medium confidence means an asset was updated outside the grace window. An asset uploader that differs from the release author is reported as a low confidence note but does not by itself produce `DRIFTED`: release automation such as `github-actions[bot]` commonly uploads assets for a human author, and in a real scan this pattern accounted for most uploader differences. A bot uploader also does not raise the confidence of a timing signal. Confidence describes the strength of the signal, not whether the file is malicious.

GitHub's API cannot distinguish an asset that was added after publication from one that was deleted and uploaded again. When an asset's creation and update times match, the report says "uploaded ... (added late or replaced)". Slow CI matrices can upload their last assets just after the 10 minute window; raise it with `--grace` if that is normal for a project you use.

Release metadata is a signal, not a complete history. A replaced asset can retain its URL. GitHub's current digest describes its current bytes, not its original bytes. Different release authors and asset uploaders are common in automated publishing, so inspect that signal before treating it as malicious. An `OK` verdict does not mean safe.

### What counts as yours

A changed release file only matters if it is what you installed, so each tool is labelled by how it got onto the machine:

- **Binary from the release:** Homebrew casks, Scoop, pipx installs from a release file, and tools in a manual map. Changes fail the check. For casks, Scoop and pipx, only files that could be for this machine count: a file whose name says it is for another OS or CPU, such as `tool_windows_amd64.exe` on a Mac, is shown as `CHANGED` instead. Files whose name does not say, such as checksums or source archives, always count. Map entries count every platform, because a map is often checked from a CI runner on another OS than the machines that download the files.
- **Built from source:** `go install` (from the Go module proxy), `cargo install` (from crates.io or git), Homebrew formulae (built from source or installed as a bottle from ghcr.io) and pipx installs from git. The GitHub release files were not what got installed, so changes to them are shown as `CHANGED`. Homebrew's own pins are still compared and can still give `MISMATCH`. For these tools, then, the check only fails on a deleted release or a Homebrew pin that disagrees; release file changes are warnings. If you want Go or Cargo tools held to a fixed file, install a release binary and list it in a map.

When Homebrew or Scoop tells `releasedrift` the exact file it downloaded, that file always counts, whatever its name or the kind of install. That covers an Intel-only app on an Apple Silicon Mac, the x64 build on Windows on ARM, and tap formulae that download a ready-made binary. Only the other files in that release are set aside.

A release in your snapshot that is now gone (GitHub returns 404 for its tag) is `DRIFTED` for every kind of install, also when the same version now answers under another spelling of the tag, such as `1.2.3` instead of `v1.2.3`. A file added to a release after the snapshot cannot change a file you already have, so it is shown as `CHANGED`; a change to an asset's label or other metadata, with the same file, digest and ID, is a note. `--strict` turns every `CHANGED` back into `DRIFTED`. The platform match only looks at file names, so it can be wrong for unusual naming; `--explain` shows which files were set aside and why.

### Output

The default output starts with a header (version, tools, releases checked and snapshot date). Each `DRIFTED` or `MISMATCH` release gets its own entry with a one-line reason. Unprotected, immutable, unchecked and unmapped tools are listed on one line each, and the output ends with a verdict and the next command to run. If some releases could not be checked, each distinct reason is printed once under the verdict, such as a rate limit, a rejected token or a moved repository. `--all` gives every tool its own line with its reason. Lines fit the terminal width. In a terminal it is coloured and shows progress on stderr while it scans. Colour is turned off when output is piped, when `NO_COLOR` is set, and in `--json`; `FORCE_COLOR=1` turns it on. `--explain TOOL` lists every signal, note, check and gap for one tool.

### What gets discovered

- Homebrew formulae and casks from `brew info --json=v2 --installed`. Only GitHub release or archive URLs map automatically. A pinned Homebrew SHA-256 is compared only when the installed version matches the current formula or cask definition and the URL exactly matches a release asset.
- Go binaries in `$GOBIN`, or `~/go/bin` (respecting `$GOPATH`). `go version -m` reads build metadata without executing the target binary. The Go command must be installed for this discoverer.
- Cargo installs in `~/.cargo/.crates2.json` (or `$CARGO_HOME`). Git installs may identify the repository directly. Registry installs use locally cached `Cargo.toml` repository metadata when available.
- pipx main packages from `pipx list --json`. A GitHub Git URL, release download, or tag archive must specify the installed version with or without a leading `v`. PyPI package names alone remain `UNKNOWN`.
- Scoop apps from `~/scoop/apps/<app>/current/manifest.json` (or `$SCOOP/apps`). For architecture-specific downloads, `install.json` identifies which entry to use.
- Manual entries from `./releasedrift.yml` or `--map FILE`. Entries override discovered tools with the same name.

```yaml
ovhcloud-cli: ovh/ovhcloud-cli@v0.15.0
mytool: owner/repo@1.2.3
```

Despite the `.yml` name, the map is not YAML: quoted values and lists are rejected.

The map uses the simple `name: owner/repo@version` format shown above. The version in a manual map is the exact GitHub tag. For automatically discovered tools, `releasedrift` tries up to four tags in order and uses the first release it finds: the tag in a Homebrew release or archive URL when the installed version matches the current definition; the same URL pattern with the installed version (for example `openssl-3.6.1` or `release-2.1.12-stable`); the version with a `v` prefix; and the version without one. Homebrew revision suffixes such as `_1` are dropped. Each try is one `GET /repos/{owner}/{repo}/releases/tags/{tag}` request. If GitHub redirects it because the repository was renamed or moved, the check reports the new name and does not follow the redirect. `--explain` shows which tags were tried. Tags that return 404 are remembered in the cache for six hours, except tags in your snapshot, which are asked first and always asked again so a deleted release is noticed. If the project uses another tag convention, set the exact tag in the manual map. Full YAML features are not supported.

### Snapshots and cache

`snapshot` writes `~/.releasedrift/ledger.json` (or the file given with `--ledger`) with asset names, IDs, SHA-256 digests when available, and creation and update timestamps. `check` compares live assets with that snapshot. `watch` repeats the check and stops with exit code 1 when it finds drift or a SHA-256 mismatch; an incomplete check does not stop it. A snapshot is trust on first use: it cannot establish whether an asset was changed before the snapshot. After an upgrade, the new version is not in the snapshot yet. `check` says so instead of "All clear", lists those releases, and in a terminal offers to add them. Running `snapshot` again adds new versions to the baseline. A release whose files were replaced, removed or added to since the last snapshot keeps its old entry, and `snapshot` names it, so the change stays visible until you accept it with `snapshot --only TOOL`. It exits 1 if a change it kept is `DRIFTED`. If a release from your map or `--only` cannot be fetched, `snapshot` exits 2 and leaves the file as it was. When an asset changes, the report names the asset, when GitHub says it was uploaded (if its timestamps changed), and the old and new digest.

Checks do not modify installed tools. `snapshot` writes the ledger, and any command may write `~/.releasedrift/cache.json` with GitHub release JSON and ETags. A later check sends `If-None-Match` and uses the cached release on a `304` response. [GitHub says](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api) an authenticated `304` conditional request avoids the primary rate limit. Set `RELEASEDRIFT_HOME` to use another state directory. No downloaded binaries are run or fetched by `releasedrift`.

### What it can't tell you

- Whether an asset was replaced before your first snapshot if no independent old digest exists.
- Whether the bytes installed on your machine match a release asset. Homebrew pins are compared with GitHub's current digest only when the exact release asset URL matches.
- Whether a different uploader was malicious. Automation often uses a separate account.
- Whether a release attestation is valid. Use [`gh release verify`](https://cli.github.com/manual/gh_release_verify) for that check.
- Whether a release without the expected tag is absent or simply follows another naming convention. Use a manual map with the exact tag.

### Privacy

The CLI's own HTTP requests go only to `api.github.com`, and redirects are rejected. It sends repository and tag paths plus a token header if one is available. It has no telemetry and does not upload local inventory as a batch. `gh auth token --no-refresh` reads local credentials. The Homebrew command may independently refresh Homebrew's metadata cache and contact Homebrew services. Check the [security policy](SECURITY.md) before sharing detailed output.

## Example result

A scan of 104 Homebrew formulae and casks on an Apple M1 Pro (19 December 2026, default settings; most scans took about 6 seconds) reported 0 `MISMATCH`, 1 `DRIFTED`, 45 `UNPROTECTED`, 3 `OK` and 55 `UNKNOWN` (48 not mapped to GitHub, 5 releases without assets, 2 without a release for any tag tried). Homebrew's pinned SHA-256 matched GitHub's digest for all 11 release assets where both were available. With 0.1.6, at 80 columns, the default output for that scan is:

```text
releasedrift  0.1.6  ·  104 tools  ·  54 releases  ·  no snapshot yet

✖ DRIFTED jpeg-turbo 3.2.1  ·  libjpeg-turbo/libjpeg-turbo
          4 assets uploaded late on 2026-12-02 · high confidence

▲ mutable        45  age, brotli, c-ares, fd, fmt, fzf, gd, and 30 more
✔ immutable       3  ada-url, gh, openssl@4
? not checked     7  argon2, hdrhistogram_c, libvpx, llhttp, luajit, and 2 more
· not on GitHub  48  aom, apr, apr-util, autoconf, ca-certificates, and 38 more

✖ 1 release changed after publishing. Often benign; review before acting.
Next  releasedrift --explain jpeg-turbo   see each changed asset
```

The one `DRIFTED` result was `jpeg-turbo` 3.2.1: four `.deb.sig` signature files were uploaded by the release author on 2 December 2026, five weeks after the release was published. That fits a maintainer adding signatures later and may be benign. Since 0.1.9, `jpeg-turbo` is shown as `CHANGED` rather than `DRIFTED`, because a Homebrew formula is built from source or installed as a bottle, not downloaded from those release files. With `--strict`, six more releases are `DRIFTED`, and the default run shows them as notes instead:

```text
TOOL        VERSION  SOURCE            STRICT CONFIDENCE  FIRST LATE UPLOAD
fmt         12.1.0   fmtlib/fmt        high               provenance file added about 7 months after publication
libvmaf     3.2.1    Netflix/vmaf      medium             one Linux zip uploaded 13 min after publication
lz4         1.10.0   lz4/lz4           high               Windows zips uploaded 12 days after publication
lz4         1.11.1   lz4/lz4           medium             all assets uploaded about 19 hours after publication
tidy-html5  5.8.0    htacg/tidy-html5  high               macOS packages uploaded almost 5 days later
zstd        1.5.7_1  meta/zstd         high               Windows zips uploaded 9 days after publication
```

In all of these, assets changed after publish; this may be benign. Each late asset's creation and update times are equal, which fits files added after the release was published, such as a slow CI job or a maintainer uploading a build later. Nothing in the metadata suggests compromise, and the tool cannot prove or rule out a replacement. The tables above are condensed from the real output.

## Scope

GitHub documents the [release](https://docs.github.com/en/rest/releases/releases) and [asset](https://docs.github.com/en/rest/releases/assets) API fields used here. If an older release omits an asset digest or other field, the report lists what it could not check. The tool does not verify GitHub's cryptographic release attestation. `releasedrift` focuses on local inventory and repeat checks against a saved baseline.

## Related tools

Some of these cover the same ground better when you can use them. If you install through a lockfile-based installer such as [aqua](https://aquaproj.github.io/) or [mise](https://mise.jdx.dev/) with a lockfile, the file hash is pinned at install time and checked on every download, which is stronger than comparing release metadata. If a release is immutable, `gh release verify-asset` checks a downloaded file against GitHub's signed attestation; `releasedrift` does not verify attestations. `releasedrift` is meant as a cheap extra layer for tools nobody pinned: what is already on a machine, installed through Homebrew, Go, Cargo, pipx or Scoop, or a short list of release binaries in CI.

- [`gh release verify`](https://cli.github.com/manual/gh_release_verify) and [`gh release verify-asset`](https://cli.github.com/manual/gh_release_verify-asset) are consumer-side checks. They verify a release, or a local file, against the signed attestation that GitHub creates for immutable releases, so they apply to immutable releases only.
- [`ghir`](https://github.com/suzuki-shunsuke/ghir) is maintainer-side. It makes a repository's existing releases immutable, which closes the gap left by the setting only applying to future releases. It needs write access to the repository.
- [`release_auditor`](https://github.com/nightwatchcybersecurity/release_auditor) checks a given repository's recent releases (five by default) for assets created or modified after publication or by someone other than the release author. Its repository was archived in October 2026.

## Development

```sh
npm ci
npm test
npm pack --dry-run
```

See [CONTRIBUTING.md](CONTRIBUTING.md) to add a discoverer.
