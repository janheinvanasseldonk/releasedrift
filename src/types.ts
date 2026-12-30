export interface Source { owner: string; repo: string }
export interface Evidence {
  discoverer: string;
  detail: string;
  assetUrl?: string;
  sha256?: string;
  releaseTag?: string;
  /** Tag pattern from the package manager's current URL, with {version} in place of the version. */
  tagTemplate?: string;
  /** binary: a file from the GitHub release was installed. source: built from source or another registry. */
  install?: 'binary' | 'source';
}
export interface InstalledTool {
  name: string;
  version: string;
  source?: Source;
  evidence: Evidence;
}
export interface Discoverer {
  name: string;
  discover(): Promise<InstalledTool[]>;
}
export interface Asset {
  id?: number;
  name: string;
  browser_download_url?: string;
  digest?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  uploader?: { login?: string } | null;
}
export interface Release {
  tag_name: string;
  published_at?: string | null;
  immutable?: boolean;
  author?: { login?: string } | null;
  assets?: Asset[];
}
export type Verdict = 'DRIFTED' | 'MISMATCH' | 'CHANGED' | 'UNPROTECTED' | 'OK' | 'UNKNOWN';
export type Confidence = 'high' | 'medium' | 'low';
export interface Signal {
  kind: 'late-update' | 'different-uploader' | 'homebrew-mismatch' | 'scoop-mismatch' | 'snapshot-change' | 'release-deleted';
  asset?: string;
  detail: string;
  confidence: Confidence;
  /** Shown in --explain and --json but never sets DRIFTED by itself. */
  informational?: boolean;
  /** For snapshot-change signals: what the asset looked like in the snapshot and now. */
  change?: AssetChange;
  /** Why a change does not fail the check, e.g. the install was built from source, or the file was already like this in the snapshot. */
  scope?: 'built-from-source' | 'other-platform' | 'added-file' | 'metadata-only' | 'in-snapshot';
}
export interface AssetState { id?: number | null; digest?: string | null; created_at?: string | null; updated_at?: string | null }
export interface AssetChange {
  asset: string;
  /** replaced: new upload under the same name; modified: metadata changed without a new upload. */
  type: 'replaced' | 'modified' | 'removed' | 'added';
  /** Fields that differ from the snapshot. */
  fields: string[];
  snapshot_at?: string;
  before?: AssetState;
  after?: AssetState;
}
export interface Result {
  tool: InstalledTool;
  tag?: string;
  verdict: Verdict;
  reasons: string[];
  checked: string[];
  unchecked: string[];
  confidence?: Confidence;
  signals: Signal[];
  error?: boolean;
  release?: Release;
  /** With a snapshot: whether this release is in it. */
  snapshot?: 'covered' | 'missing';
}
