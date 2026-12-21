import type { Source } from '../types.js';

export function githubSource(value: string): Source | undefined {
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if (url.hostname.toLowerCase() !== 'github.com') return undefined;
  const [owner, rawRepo] = url.pathname.split('/').filter(Boolean);
  if (!owner || !rawRepo) return undefined;
  const repo = rawRepo.replace(/\.git$/, '');
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) return undefined;
  return { owner, repo };
}

export function releaseAssetUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.hostname.toLowerCase() === 'github.com' && /^\/[^/]+\/[^/]+\/releases\/download\/[^/]+\/[^/]+/.test(url.pathname);
  } catch { return false; }
}

export function githubDownloadSource(value: string): Source | undefined {
  const source = githubSource(value);
  if (!source) return undefined;
  try {
    const path = new URL(value).pathname;
    return /^\/[^/]+\/[^/]+\/(?:releases\/download|archive)\//.test(path) ? source : undefined;
  } catch { return undefined; }
}

export function releaseTagFromUrl(value: string): string | undefined {
  try {
    const path = new URL(value).pathname;
    const release = /^\/[^/]+\/[^/]+\/releases\/download\/([^/]+)\//.exec(path);
    if (release) return decodeURIComponent(release[1]);
    const archive = /^\/[^/]+\/[^/]+\/archive\/refs\/tags\/(.+?)(?:\.tar\.gz|\.zip|\.tgz)$/.exec(path);
    return archive ? decodeURIComponent(archive[1]) : undefined;
  } catch { return undefined; }
}

/** Turn the current URL's tag into a pattern, e.g. openssl-3.6.2 with version 3.6.2 becomes openssl-{version}. */
export function tagTemplate(url: string, currentVersion: string): string | undefined {
  const tag = releaseTagFromUrl(url);
  if (!tag || !currentVersion) return undefined;
  const index = tag.lastIndexOf(currentVersion);
  if (index < 0) return undefined;
  return tag.slice(0, index) + '{version}' + tag.slice(index + currentVersion.length);
}
