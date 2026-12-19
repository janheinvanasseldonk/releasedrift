export interface Source { owner: string; repo: string }
export interface Evidence {
  discoverer: string;
  detail: string;
  assetUrl?: string;
  sha256?: string;
  releaseTag?: string;
  /** Tag pattern from the package manager's current URL, with {version} in place of the version. */
  tagTemplate?: string;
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
export type Verdict = 'DRIFTED' | 'MISMATCH' | 'UNPROTECTED' | 'OK' | 'UNKNOWN';
export type Confidence = 'high' | 'medium' | 'low';
export interface Signal {
  kind: 'late-update' | 'different-uploader' | 'homebrew-mismatch' | 'scoop-mismatch' | 'snapshot-change';
  asset?: string;
  detail: string;
  confidence: Confidence;
  /** Shown in --explain and --json but never sets DRIFTED by itself. */
  informational?: boolean;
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
}
