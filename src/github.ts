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
  /** For rate limits: when GitHub says requests work again (ms since epoch). */
  resetAt?: number;
  constructor(message: string, readonly status: number) { super(message); }
}

export class GitHubClient {
  private requests = new Map<string, Promise<Release | undefined>>();
  private cache?: Promise<CacheFile>;
  private dirty = false;
  /** Set when a request hit the rate limit, so watch can wait until then. */
  rateLimitedUntil?: number;

  constructor(private readonly request: Fetch = fetch, private readonly token = '', private readonly cachePath = '') {}

  private async loadCache(): Promise<CacheFile> {
    if (!this.cache) this.cache = (async () => {
      if (!this.cachePath) return { version: 1, entries: {} };
      try {
        const data = JSON.parse(await readFile(this.cachePath, 'utf8'));
        if (data && typeof data === 'object' && !Array.isArray(data) && data.version === 1 && data.entries && typeof data.entries === 'object' && !Array.isArray(data.entries)) {
          return data;
        }
      } catch {
        // Cache is disposable; ignore unreadable or corrupt files and rebuild.
      }
      return { version: 1, entries: {} };
    })();
    return this.cache;
  }

  private async get(path: string, fresh: boolean): Promise<Release | undefined> {
    const cache = await this.loadCache();
    const missedAt = Date.parse(cache.misses?.[path] ?? '');
    if (!fresh && Number.isFinite(missedAt) && Date.now() - missedAt < MISS_TTL_MS) return undefined;
    const prior = cache.entries[path];
    const attempt = () => this.request(`https://api.github.com${path}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2026-03-10',
        'User-Agent': 'releasedrift',
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        ...(prior?.etag ? { 'If-None-Match': prior.etag } : {})
      },
      // Redirects are not followed; a moved repository is reported instead.
      redirect: 'manual',
      signal: AbortSignal.timeout(8000)
    });
    // One retry for a dropped connection or a timeout.
    const response = await attempt().catch(() => attempt()).catch((error: any) => {
      const reason = error?.name === 'TimeoutError' ? 'timed out after 8 s' : error?.cause?.code ?? error?.message ?? String(error);
      throw new GitHubError(`Network error reaching api.github.com: ${reason}`, 0);
    });
    if (response.status >= 300 && response.status < 400 && response.status !== 304) throw new GitHubError(await this.moved(path, response.headers.get('location')), response.status);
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
        const error = new GitHubError(`GitHub API rate limit reached.${when}${wait}${auth}`, response.status);
        error.resetAt = retry && /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Number.isFinite(resetMs) ? resetMs : undefined;
        this.rateLimitedUntil = error.resetAt ?? Date.now() + 60 * 60_000;
        throw error;
      }
      if (response.status === 401 && this.token) throw new GitHubError('GitHub rejected the token (expired or wrong). Check GITHUB_TOKEN, or sign in again with gh auth login.', 401);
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

  /**
   * GitHub answers a renamed or transferred repository with a redirect to
   * /repositories/ID/... Look up that ID once to say where it went.
   */
  private async moved(path: string, location: string | null): Promise<string> {
    const [, owner, repo] = /^\/repos\/([^/]+)\/([^/]+)\//.exec(path) ?? [];
    const old = `${decodeURIComponent(owner ?? '')}/${decodeURIComponent(repo ?? '')}`;
    const id = /^https:\/\/api\.github\.com\/repositories\/(\d+)\//.exec(location ?? '')?.[1];
    if (id) {
      try {
        const response = await this.request(`https://api.github.com/repositories/${id}`, {
          headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10', 'User-Agent': 'releasedrift', ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}) },
          redirect: 'manual', signal: AbortSignal.timeout(8000)
        });
        const name = response.ok ? (await response.json() as { full_name?: string }).full_name : undefined;
        if (name) return `GitHub repository ${old} moved to ${name}. Update the map or reinstall the tool from the new name.`;
      } catch { /* Fall through to the general message. */ }
    }
    return `GitHub repository ${old} moved or was renamed (GitHub redirects it). Update the map or reinstall the tool from the new name.`;
  }

  /** fresh skips the remembered 404s, for releases a snapshot says existed. */
  release(source: Source, tag: string, fresh = false): Promise<Release | undefined> {
    const path = `/repos/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/releases/tags/${encodeURIComponent(tag)}`;
    if (!this.requests.has(path)) this.requests.set(path, this.get(path, fresh));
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
