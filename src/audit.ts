import type { Asset, Confidence, InstalledTool, Release, Result, Signal } from './types.js';
import { GitHubClient } from './github.js';
import { releaseAssetUrl } from './discoverers/shared.js';

function normalizedDigest(value?: string | null): string | undefined {
  if (!value) return undefined;
  const digest = value.toLowerCase();
  return /^sha256:[a-f0-9]{64}$/.test(digest) ? digest : undefined;
}

function time(value?: string | null): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

function matchingAsset(assets: Asset[], url: string): Asset | undefined {
  return assets.find(asset => asset.browser_download_url === url);
}

// Release automation commonly uploads assets as a bot account on behalf of a
// human release author, so a bot uploader does not strengthen a timing signal.
function isBotUploader(signal: Signal): boolean {
  return /uploaded by [^,]+\[bot\],/.test(signal.detail);
}

export interface Policy {
  /** Treat every late upload as drift, as in 0.1.1 and earlier. */
  strict?: boolean;
  /** Late uploads newer than this count as drift; older ones are notes. */
  recentMs?: number;
  now?: number;
  /** Releases in the snapshot, as owner/repo@tag. Their 404s are never taken from the cache. */
  snapshotted?: Set<string>;
}

export const DEFAULT_RECENT_MS = 30 * 24 * 60 * 60_000;

/** The verdict for a release when nothing about it counts as drift. */
export function withoutDrift(release: Release, immutableNote = 'no recent late asset updates found'): { verdict: 'UNPROTECTED' | 'OK' | 'UNKNOWN'; reason: string } {
  if (release.immutable === false) return { verdict: 'UNPROTECTED', reason: 'Release is mutable; no verified release attestation was checked' };
  if (release.immutable === true && time(release.published_at) !== undefined && release.author?.login && (release.assets ?? []).every(asset => time(asset.updated_at) !== undefined && asset.uploader?.login)) {
    return { verdict: 'OK', reason: `Release reports immutable; ${immutableNote}` };
  }
  return { verdict: 'UNKNOWN', reason: 'Metadata needed for a complete check is missing' };
}

export function assess(tool: InstalledTool, release: Release, graceMinutes = 10, policy: Policy = {}): Result {
  const now = policy.now ?? Date.now();
  const recentMs = policy.recentMs ?? DEFAULT_RECENT_MS;
  const notes: string[] = [];
  const reasons: string[] = [];
  const checked: string[] = [];
  const unchecked: string[] = [];
  const signals: Signal[] = [];
  const uploaderNotes: string[] = [];
  const assets = release.assets;
  let drifted = false;
  let mismatch = false;
  if (!Array.isArray(assets) || assets.length === 0) {
    return { tool, tag: release.tag_name, release, verdict: 'UNKNOWN', reasons: ['Release has no API-listed assets'], checked, unchecked: ['asset timestamps', 'asset uploader', 'asset digests'], signals };
  }
  const published = time(release.published_at);
  if (published === undefined) unchecked.push('release published_at missing');
  else checked.push('asset updated_at against release published_at');
  const author = release.author?.login;
  if (!author) unchecked.push('release author missing');
  else checked.push('asset uploader against release author');
  for (const asset of assets) {
    const updated = time(asset.updated_at);
    if (published !== undefined && updated !== undefined && updated - published > graceMinutes * 60_000) {
      const created = time(asset.created_at);
      // GitHub cannot tell an asset added after publication from one deleted and re-uploaded.
      const uploadedLate = created !== undefined && updated - created < 60_000;
      const detail = uploadedLate
        ? `${asset.name}: uploaded ${asset.updated_at}, more than ${graceMinutes}m after publication (added late or replaced)`
        : `${asset.name}: updated ${asset.updated_at}, more than ${graceMinutes}m after publication`;
      // Late uploads long ago are common and usually benign (a build added
      // later, a slow CI job), so they are notes unless recent or --strict.
      if (policy.strict || now - updated <= recentMs) {
        drifted = true;
        reasons.push(detail);
        signals.push({ kind: 'late-update', asset: asset.name, detail, confidence: updated - published > 24 * 60 * 60_000 ? 'high' : 'medium' });
      } else {
        notes.push(`${detail}; historical, not counted as drift`);
        signals.push({ kind: 'late-update', asset: asset.name, detail, confidence: 'low', informational: true });
      }
    }
    if (published !== undefined && updated === undefined) unchecked.push(`${asset.name}: updated_at missing`);
    const uploader = asset.uploader?.login;
    if (author && uploader && author.toLowerCase() !== uploader.toLowerCase()) {
      const detail = `${asset.name}: uploaded by ${uploader}, release authored by ${author}`;
      uploaderNotes.push(detail);
      signals.push({ kind: 'different-uploader', asset: asset.name, detail, confidence: 'low', informational: true });
    }
    if (author && !uploader) unchecked.push(`${asset.name}: uploader missing`);
    if (!normalizedDigest(asset.digest)) unchecked.push(`${asset.name}: SHA-256 digest unavailable`);
  }
  const pinned = tool.evidence.sha256?.toLowerCase();
  const assetUrl = tool.evidence.assetUrl;
  const scoop = tool.evidence.discoverer === 'scoop';
  const manager = scoop ? 'Scoop' : 'Homebrew';
  if (pinned && assetUrl && releaseAssetUrl(assetUrl)) {
    const asset = matchingAsset(assets, assetUrl);
    if (!asset) unchecked.push(`${manager} URL has no matching release asset`);
    else {
      const live = normalizedDigest(asset.digest);
      if (!live) unchecked.push(`${manager} comparison: current digest unavailable`);
      else {
        checked.push(`${manager} pinned SHA-256 against current release asset digest`);
        if (`sha256:${pinned}` !== live) {
          mismatch = true;
          const detail = `${asset.name}: ${manager} pinned SHA-256 differs from current GitHub digest`;
          reasons.push(detail);
          signals.push({ kind: scoop ? 'scoop-mismatch' : 'homebrew-mismatch', asset: asset.name, detail, confidence: 'high' });
        }
      }
    }
  } else if (scoop || tool.evidence.discoverer === 'homebrew') {
    unchecked.push(`${manager} comparison: no pinned SHA-256 for a matching release asset URL`);
  }
  if (release.immutable === true) checked.push('release immutable flag');
  else if (release.immutable === false) checked.push('release immutable flag is false');
  else unchecked.push('release immutable flag missing');
  unchecked.push('cryptographic release attestation not verified', 'installed binary bytes not hashed');
  reasons.push(...notes, ...uploaderNotes);
  let verdict: Result['verdict'];
  if (mismatch) verdict = 'MISMATCH';
  else if (drifted) verdict = 'DRIFTED';
  else {
    const calm = withoutDrift(release);
    verdict = calm.verdict;
    reasons.unshift(calm.reason);
  }
  const counted = signals.filter(signal => !signal.informational);
  const confidence: Confidence | undefined = verdict === 'DRIFTED'
    ? counted.some(signal => signal.confidence === 'high') || (counted.some(signal => signal.kind === 'late-update') && signals.some(signal => signal.kind === 'different-uploader' && !isBotUploader(signal))) ? 'high'
      : counted.some(signal => signal.confidence === 'medium') ? 'medium' : 'low'
    : verdict === 'MISMATCH' ? 'high' : undefined;
  return { tool, tag: release.tag_name, verdict, reasons, checked, unchecked, confidence, signals, release };
}

export async function audit(tools: InstalledTool[], client: GitHubClient, graceMinutes = 10, policy: Policy = {}, onProgress?: (mappedDone: number) => void): Promise<Result[]> {
  const results: Result[] = new Array(tools.length);
  let next = 0;
  let mappedDone = 0;
  await Promise.all(Array.from({ length: Math.min(4, tools.length) }, async () => {
    while (next < tools.length) {
      const index = next++;
      results[index] = await auditOne(tools[index], client, graceMinutes, policy);
      if (tools[index].source) onProgress?.(++mappedDone);
    }
  }));
  return results;
}

const MAX_TAG_LOOKUPS = 4;

/**
 * Release tags to try, most specific first. Manual maps name the exact tag.
 * Otherwise try a tag from the package manager's URL, then the version with
 * and without a v prefix. Homebrew revision suffixes such as _1 are dropped.
 */
export function tagCandidates(tool: InstalledTool): string[] {
  if (tool.evidence.discoverer === 'manual') return [tool.version];
  // Scoop's installed manifest identifies the exact tag, even when its version differs.
  if (tool.evidence.discoverer === 'scoop' && tool.evidence.releaseTag) return [tool.evidence.releaseTag];
  const version = tool.evidence.discoverer === 'homebrew' ? tool.version.replace(/_\d+$/, '') : tool.version;
  const bare = /^v\d/.test(version) ? version.slice(1) : version;
  const candidates = [
    tool.evidence.releaseTag,
    tool.evidence.tagTemplate?.replace('{version}', bare),
    `v${bare}`,
    bare
  ];
  return [...new Set(candidates.filter((tag): tag is string => !!tag))].slice(0, MAX_TAG_LOOKUPS);
}

async function auditOne(tool: InstalledTool, client: GitHubClient, graceMinutes: number, policy: Policy): Promise<Result> {
    if (!tool.source) return { tool, verdict: 'UNKNOWN', reasons: [tool.evidence.detail.startsWith('Discovery failed:') ? tool.evidence.detail : 'GitHub repository could not be determined locally'], checked: [], unchecked: ['release metadata'], signals: [], error: tool.evidence.detail.startsWith('Discovery failed:') };
    try {
      const source = tool.source;
      const manual = tool.evidence.discoverer === 'manual';
      const known = (tag: string) => !!policy.snapshotted?.has(`${source.owner}/${source.repo}`.toLowerCase() + `@${tag}`);
      // A tag in the snapshot is asked first, so a release republished under
      // another spelling of the tag cannot take its place unnoticed.
      const all = tagCandidates(tool);
      const candidates = [...all.filter(known), ...all.filter(tag => !known(tag))];
      for (const [index, tag] of candidates.entries()) {
        const release = await client.release(source, tag, manual || known(tag));
        if (!release) continue;
        const result = assess(tool, release, graceMinutes, policy);
        if (index > 0) result.checked.push(`release tag ${tag} found after trying ${candidates.slice(0, index).join(', ')}`);
        return result;
      }
      // Someone typed this map entry, so finding nothing means a mistake in it.
      // A release in the snapshot did exist; compareLedger reports it as deleted.
      if (manual && !candidates.some(known)) return { tool, tag: candidates[0], verdict: 'UNKNOWN', reasons: [`No GitHub release found for ${source.owner}/${source.repo}@${candidates[0]}; check the repository and tag in ${tool.evidence.detail}`], checked: [], unchecked: ['release metadata'], signals: [], error: true };
      return { tool, tag: candidates[0], verdict: 'UNKNOWN', reasons: [`No GitHub release found for tag ${candidates.join(', ')}`], checked: [], unchecked: ['release metadata'], signals: [] };
    } catch (error: any) {
      return { tool, verdict: 'UNKNOWN', reasons: [error.message ?? String(error)], checked: [], unchecked: ['release metadata'], signals: [], error: true };
    }
}
