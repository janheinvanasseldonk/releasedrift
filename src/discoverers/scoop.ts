import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Discoverer, InstalledTool } from '../types.js';
import { githubDownloadSource, releaseAssetUrl, releaseTagFromUrl } from './shared.js';

interface Download {
  url?: string | string[];
  hash?: string | string[];
}
interface Manifest extends Download {
  version: string;
  architecture?: Record<string, Download>;
}

function single(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value.length === 1 && typeof value[0] === 'string' ? value[0] : undefined;
  return typeof value === 'string' ? value : undefined;
}

async function record<T>(path: string): Promise<T | undefined> {
  try {
    // Windows PowerShell can write a UTF-8 byte order mark.
    return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error instanceof SyntaxError || ['ENOENT', 'ENOTDIR', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
    throw error;
  }
}

function installed(name: string, manifest: Manifest, arch?: string): InstalledTool {
  const tool: InstalledTool = {
    name, version: manifest.version,
    evidence: { discoverer: 'scoop', detail: 'Scoop manifest has no unambiguous GitHub release' }
  };
  let entry: Download | undefined;
  if (manifest.architecture !== undefined) {
    if (!arch || !manifest.architecture || !Object.hasOwn(manifest.architecture, arch)) return tool;
    entry = manifest.architecture[arch];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return tool;
  }
  // Scoop uses URL fragments to rename downloads locally.
  const url = single(entry?.url === undefined ? manifest.url : entry.url)?.split('#')[0];
  if (!url || !/^https:\/\/github\.com\//i.test(url)) return tool;
  const source = githubDownloadSource(url);
  const releaseTag = releaseTagFromUrl(url);
  if (!source || !releaseTag) return tool;
  const asset = releaseAssetUrl(url);
  const parts = new URL(url).pathname.split('/');
  if (parts[3] === 'releases' && (!asset || parts.length !== 7)) return tool;

  tool.source = source;
  tool.evidence = { discoverer: 'scoop', detail: 'installed Scoop manifest URL', releaseTag };
  if (asset) {
    tool.evidence.assetUrl = url;
    // A pin for a different default download cannot verify the selected asset.
    const fallback = entry?.url === undefined || single(manifest.url)?.split('#')[0] === url;
    const hash = single(entry?.hash ?? (fallback ? manifest.hash : undefined));
    if (hash && /^[0-9a-f]{64}$/i.test(hash)) tool.evidence.sha256 = hash;
  }
  return tool;
}

export async function discoverScoop(root: string): Promise<InstalledTool[]> {
  const apps = join(root, 'apps');
  const entries = await readdir(apps, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const tools: InstalledTool[] = [];
  for (const { name } of entries.filter(item => item.isDirectory() || item.isSymbolicLink())) {
    const current = join(apps, name, 'current');
    const manifest = await record<Manifest>(join(current, 'manifest.json'));
    if (typeof manifest?.version !== 'string' || !manifest.version.trim()) continue;
    const info = manifest.architecture ? await record<{ architecture?: string }>(join(current, 'install.json')) : undefined;
    tools.push(installed(name, manifest, typeof info?.architecture === 'string' ? info.architecture : undefined));
  }
  return tools;
}

export const scoop: Discoverer = {
  name: 'scoop',
  async discover() {
    if (process.platform !== 'win32' && !process.env.SCOOP) return [];
    return discoverScoop(process.env.SCOOP || join(homedir(), 'scoop'));
  }
};
