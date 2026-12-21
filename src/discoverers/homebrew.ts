import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Discoverer, InstalledTool } from '../types.js';
import { githubDownloadSource, releaseAssetUrl, releaseTagFromUrl, tagTemplate } from './shared.js';

const execFileAsync = promisify(execFile);

export function parseHomebrew(input: unknown): InstalledTool[] {
  const data = input as { formulae?: any[]; casks?: any[] };
  const found: InstalledTool[] = [];
  for (const formula of data.formulae ?? []) {
    const url = formula.urls?.stable?.url;
    for (const install of formula.installed ?? []) {
      const version = String(install.version);
      const current = version === String(formula.versions?.stable);
      found.push({ name: formula.name, version, source: typeof url === 'string' ? githubDownloadSource(url) : undefined, evidence: {
        discoverer: 'homebrew', detail: current ? 'formula stable source URL' : 'formula current source URL; installed version differs',
        assetUrl: current && typeof url === 'string' && releaseAssetUrl(url) ? url : undefined,
        releaseTag: current && typeof url === 'string' ? releaseTagFromUrl(url) : undefined,
        tagTemplate: !current && typeof url === 'string' ? tagTemplate(url, String(formula.versions?.stable ?? '')) : undefined,
        sha256: current && typeof formula.urls?.stable?.checksum === 'string' ? formula.urls.stable.checksum : undefined
      } });
    }
  }
  for (const cask of data.casks ?? []) {
    const url = cask.url;
    const versions = Array.isArray(cask.installed) ? cask.installed : [cask.installed ?? cask.version];
    for (const version of versions) {
      if (!version) continue;
      const current = String(version) === String(cask.version);
      found.push({ name: cask.token, version: String(version), source: typeof url === 'string' ? githubDownloadSource(url) : undefined, evidence: {
        discoverer: 'homebrew', detail: current ? 'cask download URL' : 'cask current download URL; installed version differs',
        assetUrl: current && typeof url === 'string' && releaseAssetUrl(url) ? url : undefined,
        releaseTag: current && typeof url === 'string' ? releaseTagFromUrl(url) : undefined,
        tagTemplate: !current && typeof url === 'string' ? tagTemplate(url, String(cask.version ?? '').split(',')[0]) : undefined,
        sha256: current && typeof cask.sha256 === 'string' && /^[a-f\d]{64}$/i.test(cask.sha256) ? cask.sha256 : undefined
      } });
    }
  }
  return found;
}

export const homebrew: Discoverer = {
  name: 'homebrew',
  async discover() {
    try {
      const { stdout } = await execFileAsync('brew', ['info', '--json=v2', '--installed'], { maxBuffer: 32 * 1024 * 1024, timeout: 15000, env: { ...process.env, HOMEBREW_NO_AUTO_UPDATE: '1' } });
      return parseHomebrew(JSON.parse(stdout));
    } catch (error: any) {
      if (error?.code === 'ENOENT') return [];
      throw new Error(`Homebrew discovery failed: ${error.message}`);
    }
  }
};
