#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { homebrew } from './discoverers/homebrew.js';
import { goBinaries } from './discoverers/go.js';
import { cargo } from './discoverers/cargo.js';
import { pipx } from './discoverers/pipx.js';
import { manualMap } from './discoverers/manual.js';
import { authToken, defaultCachePath, GitHubClient } from './github.js';
import { audit } from './audit.js';
import { compareLedger, defaultLedgerPath, readLedger, writeSnapshot } from './ledger.js';
import type { InstalledTool, Result } from './types.js';

const help = `releasedrift [check|snapshot|watch] [options]

Audit installed tools against their GitHub release metadata.

Options:
  --map FILE         Manual mappings (default: ./releasedrift.yml if present)
  --explain TOOL     Show evidence and limits for one installed tool
  --grace DURATION   Late upload window (default: 10m)
  --interval DURATION  Watch interval (default: 1h)
  --json             Machine-readable results
  --version          Show the version
  --help             Show this help

Mapping format: name: owner/repo@version
Uses GITHUB_TOKEN, then gh auth token, then anonymous API access.
Unauthenticated requests are limited to 60/hour.
Exit codes: 0 no detected drift, 1 DRIFTED or MISMATCH, 2 error or incomplete check.
`;

interface Options { command: 'check' | 'snapshot' | 'watch'; map?: string; explain?: string; grace: number; interval: number; json: boolean }

function duration(value: string): number {
  const match = /^(\d+)(s|m|h|d)$/.exec(value);
  if (!match) throw new Error(`Invalid duration ${value}; use 30s, 10m, 1h or 1d`);
  const seconds = Number(match[1]) * ({ s: 1, m: 60, h: 3600, d: 86400 } as const)[match[2] as 's' | 'm' | 'h' | 'd'];
  if (!Number.isSafeInteger(seconds) || seconds < 1) throw new Error(`Invalid duration ${value}`);
  return seconds * 1000;
}

function version(): string {
  return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
}

function parseArgs(args: string[]): Options | 'version' | undefined {
  let command: Options['command'] = 'check';
  let map: string | undefined;
  let explain: string | undefined;
  let grace = duration('10m');
  let interval = duration('1h');
  let json = false;
  let commandSeen = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') return undefined;
    if (arg === '--version' || arg === '-v') return 'version';
    if (arg === '--json') { json = true; continue; }
    if (arg === '--map' || arg === '--grace' || arg === '--interval' || arg === '--explain') {
      const value = args[++i];
      if (!value) throw new Error(`${arg} needs a value`);
      if (arg === '--map') map = value;
      if (arg === '--explain') explain = value;
      if (arg === '--grace') grace = duration(value);
      if (arg === '--interval') interval = duration(value);
      continue;
    }
    if (!arg.startsWith('-') && !commandSeen && ['check', 'snapshot', 'watch'].includes(arg)) {
      command = arg as Options['command']; commandSeen = true; continue;
    }
    throw new Error(`Unknown argument ${arg}`);
  }
  if (explain && command !== 'check') throw new Error('--explain is available with check only');
  return { command, map, explain, grace, interval, json };
}

async function discover(map?: string): Promise<InstalledTool[]> {
  const output: InstalledTool[] = [];
  const errors: string[] = [];
  for (const finder of [homebrew, goBinaries, cargo, pipx]) {
    try { output.push(...await finder.discover()); }
    catch (error: any) {
      errors.push(error.message);
      output.push({ name: finder.name, version: '?', evidence: { discoverer: finder.name, detail: `Discovery failed: ${error.message}` } });
    }
  }
  const file = resolve(map ?? 'releasedrift.yml');
  const overrides = await manualMap(file, map === undefined);
  const manualNames = new Set(overrides.map(tool => tool.name));
  const tools = [...output.filter(tool => !manualNames.has(tool.name)), ...overrides];
  if (errors.length) process.stderr.write(errors.map(message => `Discovery: ${message}\n`).join(''));
  return tools.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

function compact(value: string, width: number): string {
  return value.length > width ? value.slice(0, width - 1) + '…' : value.padEnd(width);
}

function table(results: Result[]): string {
  if (!results.length) return 'No supported installed tools found. Add releasedrift.yml or use --map FILE.\n';
  const header = ['TOOL', 'VERSION', 'SOURCE', 'VERDICT', 'CONFIDENCE', 'REASON'];
  const widths = [20, 15, 28, 12, 10, 72];
  const row = (cells: string[]) => cells.map((cell, i) => compact(cell, widths[i])).join('  ').trimEnd();
  const lines = [row(header), row(widths.map(width => '-'.repeat(width)))];
  for (const result of results) {
    const source = result.tool.source ? `${result.tool.source.owner}/${result.tool.source.repo}` : 'unmapped';
    lines.push(row([result.tool.name, result.tool.version, source, result.verdict, result.confidence ?? '', result.reasons[0] ?? '']));
    for (const reason of result.reasons.slice(1)) lines.push(`  ${reason}`);
    if (result.unchecked.length) lines.push(`  Not checked: ${result.unchecked.join('; ')}`);
  }
  return lines.join('\n') + '\n';
}

function explain(results: Result[]): string {
  return results.map(result => [
    `${result.tool.name} ${result.tool.version}: ${result.verdict}${result.confidence ? ` (confidence: ${result.confidence})` : ''}`,
    `Source: ${result.tool.source ? `${result.tool.source.owner}/${result.tool.source.repo}` : 'unmapped'}`,
    `Release tag: ${result.tag ?? 'unknown'}`,
    `Discovery: ${result.tool.evidence.discoverer}, ${result.tool.evidence.detail}`,
    ...(result.tool.evidence.assetUrl ? [`Download URL: ${result.tool.evidence.assetUrl}`] : []),
    ...(result.tool.evidence.sha256 ? [`Pinned SHA-256: ${result.tool.evidence.sha256}`] : []),
    ...result.signals.map(signal => `Signal [${signal.confidence}]: ${signal.detail}`),
    ...result.reasons.filter(reason => !result.signals.some(signal => signal.detail === reason)).map(reason => `Reason: ${reason}`),
    `Checked: ${result.checked.length ? result.checked.join('; ') : 'none'}`,
    `Not checked: ${result.unchecked.length ? result.unchecked.join('; ') : 'none'}`
  ].join('\n')).join('\n\n') + '\n';
}

async function runOnce(options: Options): Promise<Result[]> {
  const discovered = await discover(options.map);
  const tools = options.explain ? discovered.filter(tool => tool.name === options.explain) : discovered;
  if (options.explain && !tools.length) throw new Error(`Tool ${options.explain} was not found in local inventory`);
  const client = new GitHubClient(fetch, await authToken(), defaultCachePath());
  const live = await audit(tools, client, options.grace / 60_000);
  await client.saveCache();
  if (options.command === 'snapshot') {
    const count = await writeSnapshot(live);
    if (!options.json) process.stdout.write(`Saved ${count} release snapshot${count === 1 ? '' : 's'} to ${defaultLedgerPath()}\n`);
    return live;
  }
  return compareLedger(live, await readLedger());
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (!options) { process.stdout.write(help); return; }
  if (options === 'version') { process.stdout.write(`${version()}\n`); return; }
  do {
    const results = await runOnce(options);
    process.stdout.write(options.json ? JSON.stringify(results.map(({ release, ...result }) => result), null, 2) + '\n' : options.explain ? explain(results) : table(results));
    const critical = results.some(result => result.verdict === 'DRIFTED' || result.verdict === 'MISMATCH');
    if (critical) {
      if (options.command === 'watch') process.stderr.write('Release drift detected. Stopping watch.\n');
      process.exitCode = 1;
      return;
    }
    if (!results.length || results.some(result => result.error)) { process.exitCode = 2; return; }
    if (options.command !== 'watch') return;
    await new Promise(resolve => setTimeout(resolve, options.interval));
  } while (true);
}

main().catch(error => { process.stderr.write(`releasedrift: ${error.message}\n`); process.exitCode = 2; });
