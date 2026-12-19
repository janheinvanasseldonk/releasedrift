#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { homebrew } from './discoverers/homebrew.js';
import { goBinaries } from './discoverers/go.js';
import { cargo } from './discoverers/cargo.js';
import { scoop } from './discoverers/scoop.js';
import { manualMap } from './discoverers/manual.js';
import { authToken, defaultCachePath, GitHubClient } from './github.js';
import { audit, DEFAULT_RECENT_MS } from './audit.js';
import { compareLedger, defaultLedgerPath, readLedger, writeSnapshot } from './ledger.js';
import type { InstalledTool, Result } from './types.js';
import { detectStyle, progress, table } from './render.js';

const help = `releasedrift [check|snapshot|watch] [options]

Audit installed tools against their GitHub release metadata.

Typical use: run "releasedrift snapshot" once, then "releasedrift check" on a
schedule. Check exits 1 when a release asset changed since the snapshot.

Options:
  --map FILE         Manual mappings (default: ./releasedrift.yml if present)
  --map-only         Check only the manual map; skip Homebrew, Go, Cargo and Scoop
  --ledger FILE      Snapshot file (default: ~/.releasedrift/ledger.json)
  --explain TOOL     Show evidence and limits for one installed tool
  --grace DURATION   Late upload window (default: 10m)
  --recent DURATION  Late uploads newer than this count as drift (default: 30d)
  --strict           Count every late upload as drift, however old
  --interval DURATION  Watch interval (default: 1h)
  --json             Machine-readable results
  --all              List every tool, including unprotected and OK ones
  --version          Show the version
  --help             Show this help

Mapping format: name: owner/repo@version
Uses GITHUB_TOKEN, then gh auth token, then anonymous API access.
Unauthenticated requests are limited to 60/hour.
Exit codes: 0 no detected drift, 1 DRIFTED or MISMATCH, 2 error or incomplete check.
`;

interface Options { command: 'check' | 'snapshot' | 'watch'; map?: string; explain?: string; grace: number; recent: number; strict: boolean; all: boolean; mapOnly: boolean; ledger?: string; interval: number; json: boolean }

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
  let recent = DEFAULT_RECENT_MS;
  let strict = false;
  let all = false;
  let mapOnly = false;
  let ledger: string | undefined;
  let json = false;
  let commandSeen = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') return undefined;
    if (arg === '--version' || arg === '-v') return 'version';
    if (arg === '--json') { json = true; continue; }
    if (arg === '--strict') { strict = true; continue; }
    if (arg === '--all') { all = true; continue; }
    if (arg === '--map-only') { mapOnly = true; continue; }
    if (arg === '--map' || arg === '--grace' || arg === '--interval' || arg === '--explain' || arg === '--recent' || arg === '--ledger') {
      const value = args[++i];
      if (!value) throw new Error(`${arg} needs a value`);
      if (arg === '--map') map = value;
      if (arg === '--ledger') ledger = resolve(value);
      if (arg === '--explain') explain = value;
      if (arg === '--grace') grace = duration(value);
      if (arg === '--interval') interval = duration(value);
      if (arg === '--recent') recent = duration(value);
      continue;
    }
    if (!arg.startsWith('-') && !commandSeen && ['check', 'snapshot', 'watch'].includes(arg)) {
      command = arg as Options['command']; commandSeen = true; continue;
    }
    throw new Error(`Unknown argument ${arg}`);
  }
  if (explain && command !== 'check') throw new Error('--explain is available with check only');
  return { command, map, explain, grace, recent, strict, all, mapOnly, ledger, interval, json };
}

async function discover(map?: string, mapOnly = false): Promise<InstalledTool[]> {
  const output: InstalledTool[] = [];
  const errors: string[] = [];
  for (const finder of mapOnly ? [] : [homebrew, goBinaries, cargo, scoop]) {
    try { output.push(...await finder.discover()); }
    catch (error: any) {
      errors.push(error.message);
      output.push({ name: finder.name, version: '?', evidence: { discoverer: finder.name, detail: `Discovery failed: ${error.message}` } });
    }
  }
  const file = resolve(map ?? 'releasedrift.yml');
  const overrides = await manualMap(file, map === undefined);
  if (mapOnly && !overrides.length) throw new Error('--map-only needs a map: pass --map FILE or add ./releasedrift.yml');
  const manualNames = new Set(overrides.map(tool => tool.name));
  const tools = [...output.filter(tool => !manualNames.has(tool.name)), ...overrides];
  if (errors.length) process.stderr.write(errors.map(message => `Discovery: ${message}\n`).join(''));
  return tools.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

function explain(results: Result[]): string {
  return results.map(result => [
    `${result.tool.name} ${result.tool.version}: ${result.verdict}${result.confidence ? ` (confidence: ${result.confidence})` : ''}`,
    `Source: ${result.tool.source ? `${result.tool.source.owner}/${result.tool.source.repo}` : 'unmapped'}`,
    `Release tag: ${result.tag ?? 'unknown'}`,
    `Discovery: ${result.tool.evidence.discoverer}, ${result.tool.evidence.detail}`,
    ...(result.tool.evidence.assetUrl ? [`Download URL: ${result.tool.evidence.assetUrl}`] : []),
    ...(result.tool.evidence.sha256 ? [`Pinned SHA-256: ${result.tool.evidence.sha256}`] : []),
    ...result.signals.filter(signal => !signal.informational).map(signal => `Signal [${signal.confidence}]: ${signal.detail}`),
    ...result.signals.filter(signal => signal.informational).map(signal => `Note: ${signal.detail}`),
    ...result.reasons.filter(reason => !result.signals.some(signal => reason.startsWith(signal.detail))).map(reason => `Reason: ${reason}`),
    `Checked: ${result.checked.length ? result.checked.join('; ') : 'none'}`,
    `Not checked: ${result.unchecked.length ? result.unchecked.join('; ') : 'none'}`
  ].join('\n')).join('\n\n') + '\n';
}

interface Run { results: Result[]; live: Result[]; baseline: boolean }

async function runOnce(options: Options): Promise<Run> {
  const status = progress(process.stderr, detectStyle(process.stderr));
  let live: Result[];
  try {
    status.update('Reading local inventory');
    const discovered = await discover(options.map, options.mapOnly);
    const tools = options.explain ? discovered.filter(tool => tool.name === options.explain) : discovered;
    if (options.explain && !tools.length) throw new Error(`Tool ${options.explain} was not found in local inventory`);
    const client = new GitHubClient(fetch, await authToken(), defaultCachePath());
    const mapped = tools.filter(tool => tool.source).length;
    status.update(`Checking GitHub releases 0/${mapped}`);
    live = await audit(tools, client, options.grace / 60_000, { strict: options.strict, recentMs: options.recent }, done => status.update(`Checking GitHub releases ${done}/${mapped}`));
    await client.saveCache();
  } finally { status.done(); }
  const ledgerPath = options.ledger ?? defaultLedgerPath();
  if (options.command === 'snapshot') {
    const count = await writeSnapshot(live, ledgerPath);
    if (!options.json) process.stdout.write(`Saved ${count} release snapshot${count === 1 ? '' : 's'} to ${shown(ledgerPath)}\n`);
    return { results: live, live, baseline: true };
  }
  const ledger = await readLedger(ledgerPath);
  return { results: compareLedger(live, ledger), live, baseline: !!ledger };
}

const shown = (path: string) => { const rel = relative(process.cwd(), path); return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : path; };

const interactive = () => !!process.stdin.isTTY && !!process.stdout.isTTY && !process.env.CI;

/** After a first check with no snapshot, offer to save one, or explain the next step. */
async function firstRun(options: Options, live: Result[]): Promise<void> {
  const ledgerPath = options.ledger ?? defaultLedgerPath();
  const releases = live.filter(result => result.release && result.tag).length;
  const style = detectStyle(process.stdout);
  const dim = (text: string) => style.color ? `\u001b[2m${text}\u001b[22m` : text;
  const next = 'Then run "releasedrift check" on a schedule (cron, launchd or CI); it exits 1 when an asset changes.';
  if (!releases) return;
  if (!interactive()) {
    process.stderr.write(`No snapshot yet. Run "releasedrift snapshot" to save a baseline of ${releases} releases. ${next}\n`);
    return;
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await prompt.question(`\nNo snapshot yet. Save these ${releases} releases as your baseline? [y/N] `);
    if (/^y(es)?$/i.test(answer.trim())) {
      const count = await writeSnapshot(live, ledgerPath);
      process.stdout.write(`Saved ${count} release snapshot${count === 1 ? '' : 's'} to ${shown(ledgerPath)}\n${dim(next)}\n`);
    } else process.stdout.write(dim(`Skipped. Save one later with "releasedrift snapshot". ${next}`) + '\n');
  } finally { prompt.close(); }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (!options) { process.stdout.write(help); return; }
  if (options === 'version') { process.stdout.write(`${version()}\n`); return; }
  do {
    const { results, live, baseline } = await runOnce(options);
    process.stdout.write(options.json ? JSON.stringify(results.map(({ release, ...result }) => result), null, 2) + '\n' : options.explain ? explain(results) : table(results, detectStyle(process.stdout), options.all));
    if (options.command === 'check' && !baseline && !options.json && !options.explain) await firstRun(options, live);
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
