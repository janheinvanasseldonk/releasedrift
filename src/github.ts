import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import type { Release, Source } from './types.js';

export type Fetch = typeof fetch;
interface CacheEntry { etag: string; release: Release }
interface CacheFile { version: 1; entries: Record<string, CacheEntry>; misses?: Record<string, string> }
// Tags that returned 404 are remembered for a while, so repeat scans do not
// spend rate limit on fallback tags that do not exist.
export const MISS_TTL_MS = 6 * 60 * 60 * 1000;
const execFileAsync = promisify(execFile);

export const defaultCachePath = () => join(process.env.RELEASEDRIFT_HOME || join(homedir(), '.releasedrift'), 'cache.json');

export async function authToken(): Promise<string> {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    // --no-refresh keeps credential lookup local and avoids changing stored credentials.
    const { stdout } = await execFileAsync('gh', ['auth', 'token', '--hostname', 'github.com', '--no-refresh'], { timeout: 2000, maxBuffer: 4096 });
    return stdout.trim();
  } catch { return ''; }
}

export class GitHubError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export class GitHubClient {
  private requests = new Map<string, Promise<Release | undefined>>();
  private cache?: Promise<CacheFile>;
  private dirty = false;

  constructor(private readonly request: Fetch = fetch, private readonly token = '', private readonly cachePath = '') {}

  private async loadCache(): Promise<CacheFile> {
    if (!this.cache) this.cache = (async () => {
      if (!this.cachePath) return { version: 1, entries: {} };
      try {
        const data = JSON.parse(await readFile(this.cachePath, 'utf8'));
        if (data.version === 1 && data.entries && typeof data.entries === 'object') return data;
      } catch (error: any) { if (error?.code !== 'ENOENT') throw new Error(`Could not read GitHub cache: ${error.message}`); }
      return { version: 1, entries: {} };
    })();
    return this.cache;
  }

  private async get(path: string): Promise<Release | undefined> {
    const cache = await this.loadCache();
    const missedAt = Date.parse(cache.misses?.[path] ?? '');
    if (Number.isFinite(missedAt) && Date.now() - missedAt < MISS_TTL_MS) return undefined;
    const prior = cache.entries[path];
    const attempt = () => this.request(`https://api.github.com${path}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2026-03-10',
        'User-Agent': 'releasedrift',
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        ...(prior?.etag ? { 'If-None-Match': prior.etag } : {})
      },
      redirect: 'error',
      signal: AbortSignal.timeout(8000)
    });
    // One retry for a dropped connection or a timeout.
    const response = await attempt().catch(() => attempt()).catch((error: any) => {
      const reason = error?.name === 'TimeoutError' ? 'timed out after 8 s' : error?.cause?.code ?? error?.message ?? String(error);
      throw new GitHubError(`Network error reaching api.github.com: ${reason}`, 0);
    });
    if (response.status === 304) {
      if (!prior) throw new GitHubError('GitHub returned 304 without a cached release', 304);
      return prior.release;
    }
    if (response.status === 404) {
      cache.misses = { ...cache.misses, [path]: new Date().toISOString() };
      this.dirty = true;
      return undefined;
    }
    if (!response.ok) {
      const remaining = response.headers.get('x-ratelimit-remaining');
      const retry = response.headers.get('retry-after');
      const body = response.status === 403 ? await response.text() : '';
      if (response.status === 429 || (response.status === 403 && (remaining === '0' || retry || /rate limit|abuse detection/i.test(body)))) {
        const reset = response.headers.get('x-ratelimit-reset');
        const resetMs = reset && /^\d+$/.test(reset) ? Number(reset) * 1000 : NaN;
        const when = Number.isFinite(resetMs) && resetMs <= 8.64e15 ? ` Reset after ${new Date(resetMs).toISOString()}.` : '';
        const wait = retry ? ` Retry after ${retry} seconds.` : '';
        const auth = this.token ? '' : ' Set GITHUB_TOKEN or sign in with gh; unauthenticated requests are limited to 60/hour.';
        throw new GitHubError(`GitHub API rate limit reached.${when}${wait}${auth}`, response.status);
      }
      throw new GitHubError(`GitHub API returned ${response.status} for ${path}`, response.status);
    }
    const release = await response.json().catch((error: any) => {
      throw new GitHubError(`Network error reaching api.github.com: ${error?.name === 'TimeoutError' ? 'timed out after 8 s' : error?.message ?? String(error)}`, 0);
    }) as Release;
    if (!release || typeof release.tag_name !== 'string') throw new GitHubError(`Unexpected GitHub release response for ${path}`, 200);
    const etag = response.headers.get('etag');
    if (etag) {
      cache.entries[path] = { etag, release };
      this.dirty = true;
    }
    if (cache.misses?.[path]) { delete cache.misses[path]; this.dirty = true; }
    return release;
  }

  release(source: Source, tag: string): Promise<Release | undefined> {
    const path = `/repos/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/releases/tags/${encodeURIComponent(tag)}`;
    if (!this.requests.has(path)) this.requests.set(path, this.get(path));
    return this.requests.get(path)!;
  }

  async saveCache(): Promise<void> {
    if (!this.dirty || !this.cachePath) return;
    const cache = await this.loadCache();
    await mkdir(dirname(this.cachePath), { recursive: true, mode: 0o700 });
    const temporary = `${this.cachePath}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(cache, null, 2) + '\n', { mode: 0o600 });
    await rename(temporary, this.cachePath);
    this.dirty = false;
  }
}
