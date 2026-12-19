import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Discoverer, InstalledTool } from '../types.js';
import { githubDownloadSource, githubSource, releaseTagFromUrl } from './shared.js';

const execFileAsync = promisify(execFile);

interface PipxVenv {
  metadata?: { main_package?: { package?: string; package_version?: string; package_or_url?: string } };
}

export function parsePipx(input: unknown): InstalledTool[] {
  const venvs = (input as { venvs?: Record<string, PipxVenv> })?.venvs;
  if (!venvs || typeof venvs !== 'object' || Array.isArray(venvs)) throw new Error('Invalid pipx inventory');
  const found: InstalledTool[] = [];
  for (const venv of Object.values(venvs)) {
    const pkg = venv?.metadata?.main_package;
    const name = pkg?.package;
    const version = pkg?.package_version;
    if (typeof name !== 'string' || !name || typeof version !== 'string' || !version) continue;
    const spec = typeof pkg?.package_or_url === 'string' ? pkg.package_or_url.trim() : '';
    const url = spec.replace(/^[\w.-]+(?:\[[^\]]+\])?\s*@\s*/, '');
    const git = /^git\+(https:\/\/github\.com\/[\w.-]+\/[\w.-]+)@([^#?]+)(?:[?#].*)?$/i.exec(url);
    const tag = git ? git[2] : releaseTagFromUrl(url);
    const source = tag === version || tag === 'v' + version
      ? (git ? githubSource(git[1]) : githubDownloadSource(url)) : undefined;
    found.push({ name, version, source, evidence: {
      discoverer: 'pipx', detail: source ? 'pipx install URL with matching version tag' : 'No matching GitHub release in pipx metadata',
      releaseTag: source ? tag : undefined
    } });
  }
  return found;
}

export const pipx: Discoverer = {
  name: 'pipx',
  async discover() {
    try {
      const { stdout } = await execFileAsync('pipx', ['list', '--json'], { timeout: 15000, maxBuffer: 32 * 1024 * 1024 });
      return parsePipx(JSON.parse(stdout));
    } catch (error: any) {
      if (error?.code === 'ENOENT') return [];
      // Command errors and malformed JSON can include private install URLs.
      throw new Error('pipx discovery failed. Check pipx list --json.');
    }
  }
};
