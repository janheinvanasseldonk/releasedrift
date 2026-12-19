# releasedrift

Audit installed tools against their GitHub release assets. `releasedrift` discovers Homebrew, Go, Cargo, and pipx installs, checks the corresponding releases, and reports signs of asset replacement. A local snapshot lets you detect changes after your first scan.

![releasedrift explaining the result for one manually mapped release](https://raw.githubusercontent.com/janheinvanasseldonk/releasedrift/main/demo.gif)

```sh
npx releasedrift
npx releasedrift snapshot
npx releasedrift check
npx releasedrift --explain ovhcloud-cli
npx releasedrift watch --interval 1h
```

Node 20 or newer is required. Authentication uses `GITHUB_TOKEN` first, then `gh auth token --hostname github.com --no-refresh`, then anonymous access. GitHub limits unauthenticated REST API use to [60 requests per hour](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).

## Why this exists

On 19 October 2026, assets on five existing releases of `ovh/ovhcloud-cli` (v0.11.0 to v0.15.0) were replaced with malicious builds for about an hour and a half ([OVHcloud advisory](https://github.com/ovh/ovhcloud-cli/security/advisories/GHSA-862f-55f5-vmvw)). According to the [reporter's issue](https://github.com/ovh/ovhcloud-cli/issues/300) and [StepSecurity's analysis](https://www.stepsecurity.io/blog/ovhcloud-cli-github-release-swap-glassworm), `checksums.txt` was replaced too on some of those releases, so a hash file from the same release page matched the swapped files and proved nothing.

The swap was noticed because one user's CI pinned the SHA-256 of an archive outside the release, and that check started failing. StepSecurity also reports that the Homebrew cask still pinned the checksums from the original release, so it no longer matched the swapped assets. A pinned hash that disagrees with GitHub's current asset is the kind of difference the `MISMATCH` verdict looks for.

OVHcloud's advisory says the repository was not configured for release immutability. GitHub's [immutable releases](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/establish-provenance-and-integrity/prevent-release-changes) setting would block this kind of swap, but it "will only apply to future releases", so releases published before it was enabled can still change. In the scan described under [Example result](#example-result), 30 of the 36 releases checked were still mutable.

`releasedrift` checks the releases behind the tools on your machine and points out metadata that suggests assets changed after publish. It may help you notice a case like this sooner. It cannot prevent one, and most of what it flags has a benign explanation.

## Verdicts

| Verdict | Meaning |
| --- | --- |
| `DRIFTED` | An asset was uploaded or updated more than 10 minutes after publication, or changed since your local snapshot. Each signal and the overall verdict carry a confidence level. |
| `MISMATCH` | A Homebrew SHA-256 for the same `releases/download` asset URL differs from GitHub's current asset digest. Source archives are never used for this comparison. |
| `UNPROTECTED` | GitHub reports that the release is mutable. No release attestation was verified by this tool. |
| `OK` | GitHub reports that the release is immutable and the available timestamps and uploader fields show no drift. This does not verify its attestation or the bytes installed on your machine. |
| `UNKNOWN` | The GitHub repository, release, or required metadata could not be checked. The reason is printed. |

The default 10 minute window is configurable with `--grace 30m`. Use `--explain TOOL` for a detailed account of one tool's source, signals, checked fields, and gaps. Use `--json` for machine-readable results. Exit code 0 means no drift or mismatch was detected among the results, 1 means `DRIFTED` or `MISMATCH`, and 2 means an operational error or incomplete API check. `UNKNOWN` entries caused by an unmapped tool or absent release do not by themselves change the exit code.

High confidence drift means a saved snapshot changed, an asset was updated more than a day after publication, or late timing and a different human uploader occurred together. Medium confidence means an asset was updated outside the grace window. An asset uploader that differs from the release author is reported as a low confidence note but does not by itself produce `DRIFTED`: release automation such as `github-actions[bot]` commonly uploads assets for a human author, and in a real scan this pattern accounted for most uploader differences. A bot uploader also does not raise the confidence of a timing signal. Confidence describes the strength of the signal, not whether the file is malicious.

GitHub's API cannot distinguish an asset that was added after publication from one that was deleted and uploaded again. When an asset's creation and update times match, the report says "uploaded ... (added late or replaced)". Slow CI matrices can upload their last assets just after the 10 minute window; raise it with `--grace` if that is normal for a project you use.

Release metadata is a signal, not a complete history. A replaced asset can retain its URL. GitHub's current digest describes its current bytes, not its original bytes. Different release authors and asset uploaders are common in automated publishing, so inspect that signal before treating it as malicious. An `OK` verdict does not mean safe.

## What gets discovered

- Homebrew formulae and casks from `brew info --json=v2 --installed`. Only GitHub release or archive URLs map automatically. A pinned Homebrew SHA-256 is compared only when the installed version matches the current formula or cask definition and the URL exactly matches a release asset.
- Go binaries in `$GOBIN`, or `~/go/bin` (respecting `$GOPATH`). `go version -m` reads build metadata without executing the target binary. The Go command must be installed for this discoverer.
- Cargo installs in `~/.cargo/.crates2.json` (or `$CARGO_HOME`). Git installs may identify the repository directly. Registry installs use locally cached `Cargo.toml` repository metadata when available.
- pipx main packages from `pipx list --json`. A GitHub Git URL, release download, or tag archive must specify the installed version with or without a leading `v`. PyPI package names alone remain `UNKNOWN`.
- Manual entries from `./releasedrift.yml` or `--map FILE`. Entries override discovered tools with the same name.

```yaml
ovhcloud-cli: ovh/ovhcloud-cli@v0.15.0
mytool: owner/repo@1.2.3
```

The map uses the simple `name: owner/repo@version` format shown above. The version in a manual map is the exact GitHub tag. For automatically discovered tools, `releasedrift` uses the matching tag from a pipx install URL or a Homebrew release or archive URL when the installed version matches the current definition. Otherwise it prepends `v` to an unprefixed version. Each mapped tool makes one `GET /repos/{owner}/{repo}/releases/tags/{tag}` request. If the project uses another tag convention, set the exact tag in the manual map. Full YAML features are not supported.

## Snapshots

`snapshot` writes `~/.releasedrift/ledger.json` with asset names, IDs, SHA-256 digests when available, and creation and update timestamps. `check` compares live assets with that snapshot. `watch` repeats the check and stops with exit code 1 when it finds drift or a SHA-256 mismatch. A snapshot is trust on first use: it cannot establish whether an asset was changed before the snapshot. Running `snapshot` again replaces the baseline for releases it can fetch.

Checks do not modify installed tools. `snapshot` writes the ledger, and any command may write `~/.releasedrift/cache.json` with GitHub release JSON and ETags. A later check sends `If-None-Match` and uses the cached release on a `304` response. [GitHub says](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api) an authenticated `304` conditional request avoids the primary rate limit. Set `RELEASEDRIFT_HOME` to use another state directory. No downloaded binaries are run or fetched by `releasedrift`.

## What it can't tell you

- Whether an asset was replaced before your first snapshot if no independent old digest exists.
- Whether the bytes installed on your machine match a release asset. Homebrew pins are compared with GitHub's current digest only when the exact release asset URL matches.
- Whether a different uploader was malicious. Automation often uses a separate account.
- Whether a release attestation is valid. Use [`gh release verify`](https://cli.github.com/manual/gh_release_verify) for that check.
- Whether a release without the expected tag is absent or simply follows another naming convention. Use a manual map with the exact tag.

## Privacy and timing

The CLI's own HTTP requests go only to `api.github.com`, and redirects are rejected. It sends repository and tag paths plus a token header if one is available. It has no telemetry and does not upload local inventory as a batch. `gh auth token --no-refresh` reads local credentials. The Homebrew command may independently refresh Homebrew's metadata cache and contact Homebrew services. Check the [security policy](SECURITY.md) before sharing detailed output.

### Measured timing

Full inventory scans, measured on 19 December 2026 on an Apple M1 Pro with macOS 26.3, Node 25 and an authenticated `gh` token. The inventory was 104 Homebrew formulae and casks, of which 56 mapped to a GitHub repository and 36 had a matching release. Each run was `releasedrift --json` with a fresh `RELEASEDRIFT_HOME`; a cold run started with an empty cache and the warm run followed it.

| Run | Five runs (s) | Median |
| --- | --- | --- |
| Cold | 5.48, 5.52, 11.41, 16.19, 16.79 | **11.4 s** |
| Warm | 5.48, 5.64, 5.73, 7.18, 15.40 | **5.7 s** |

The spread comes from GitHub API latency; the fastest cold and warm runs were about the same. Homebrew inventory took 0.6 to 0.8 s of each run. The cache mainly saves rate limit rather than time: cold runs used about 55 rate-limited requests and warm runs about 18, which matches the 18 tag lookups that found no release and are not cached. Your timing will depend on the number of mapped tools and on the network.

### Example result

The same scan reported 2 `OK`, 30 `UNPROTECTED`, 4 `DRIFTED`, 0 `MISMATCH` and 68 `UNKNOWN` (48 not mapped to GitHub, 18 without a release for the expected tag, 2 releases without assets). Homebrew's pinned SHA-256 matched GitHub's digest for all 11 release assets where both were available. The four `DRIFTED` results, reviewed with `--explain`, all mean assets changed after publish and may be benign:

```text
TOOL        VERSION  SOURCE            VERDICT  CONFIDENCE  FIRST SIGNAL
libvmaf     3.2.1    Netflix/vmaf      DRIFTED  medium      vmaf-linux-i686-clang.zip uploaded 13 min after publication
lz4         1.10.0   lz4/lz4           DRIFTED  high        Windows zips uploaded 12 days after publication
lz4         1.11.1   lz4/lz4           DRIFTED  medium      all assets uploaded about 19 hours after publication
tidy-html5  5.8.0    htacg/tidy-html5  DRIFTED  high        macOS packages uploaded almost 5 days later
```

In all four, assets changed after publish; this may be benign. Each asset's creation and update times are equal, which fits assets added after the release was published, such as a slow CI job or a maintainer uploading a build later. Nothing in the metadata suggests compromise, and the tool cannot prove or rule out a replacement. The `libvmaf` result is a slow CI upload and clears with `--grace 15m`. The table above is condensed from the real output.

## Scope

GitHub documents the [release](https://docs.github.com/en/rest/releases/releases) and [asset](https://docs.github.com/en/rest/releases/assets) API fields used here. If an older release omits an asset digest or other field, the report lists what it could not check. The tool does not verify GitHub's cryptographic release attestation. `releasedrift` focuses on local inventory and repeat checks against a saved baseline.

## Related tools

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
