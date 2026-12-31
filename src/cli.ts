#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { homebrew } from './discoverers/homebrew.js';
import { goBinaries } from './discoverers/go.js';
import { cargo } from './discoverers/cargo.js';
import { pipx } from './discoverers/pipx.js';
import { scoop } from './discoverers/scoop.js';
import { manualMap } from './discoverers/manual.js';
import { authToken, defaultCachePath, GitHubClient } from './github.js';
import { audit, DEFAULT_RECENT_MS } from './audit.js';
import { changedSince, compareLedger, defaultLedgerPath, readLedger, savable, writeSnapshot } from './ledger.js';
import { applyScope } from './scope.js';
import type { InstalledTool, Result } from './types.js';
import { type Style, detectStyle, explainView, progress, table } from './render.js';

const help = `releasedrift [check|snapshot|watch] [options]

Audit installed tools against their GitHub release metadata.

Typical use: run "releasedrift snapshot" once, then "releasedrift check" on a
schedule. Check exits 1 when a release file you installed changed, or the
release was deleted, since the snapshot. Running snapshot again adds new
versions and keeps the old entry of any release whose files changed.

Options:
  --map FILE         Manual mappings (default: ./releasedrift.yml if present)
  --map-only         Check only the manual map; skip Homebrew, Go, Cargo, pipx and Scoop
  --ledger FILE      Snapshot file (default: ~/.releasedrift/ledger.json)
  --only TOOL        With snapshot: update only this tool, e.g. to accept a
                     legitimate re-upload (repeat or use commas for several)
  --explain TOOL     Show evidence and limits for one installed tool
  --grace DURATION   Late upload window (default: 10m)
  --recent DURATION  Late uploads newer than this count as drift (default: 30d)
  --strict           Count every change as drift: late uploads however old,
                     other platforms' files, new files, label edits, and
                     tools built from source
  --interval DURATION  Watch interval (default: 1h)
  --json             Machine-readable results
  --all              List every tool, including unprotected and OK ones
  --version          Show the version
  --help             Show this help

Mapping format: name: owner/repo@version
Uses GITHUB_TOKEN, then gh auth token, then anonymous API access.
Unauthenticated requests are limited to 60/hour.
Changes to files you did not install (another OS or CPU, or a tool built from
source) are shown as CHANGED and do not fail the check unless --strict is set.
Exit codes: 0 no detected drift, 1 DRIFTED or MISMATCH, 2 error or incomplete check.
`;

interface Options { command: 'check' | 'snapshot' | 'watch'; map?: string; explain?: string; grace: number; recent: number; strict: boolean; all: boolean; mapOnly: boolean; ledger?: string; only?: string[]; interval: number; json: boolean }

function duration(value: string, allowZero = false): number {
  const match = /^(\d+)(s|m|h|d)$/.exec(value);
  if (!match) throw new Error(`Invalid duration ${value}; use 30s, 10m, 1h or 1d`);
  const seconds = Number(match[1]) * ({ s: 1, m: 60, h: 3600, d: 86400 } as const)[match[2] as 's' | 'm' | 'h' | 'd'];
  if (!Number.isSafeInteger(seconds) || seconds < (allowZero ? 0 : 1)) throw new Error(`Invalid duration ${value}`);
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
  let only: string[] | undefined;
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
    if (arg === '--map' || arg === '--grace' || arg === '--interval' || arg === '--explain' || arg === '--recent' || arg === '--ledger' || arg === '--only') {
      const value = args[++i];
      if (!value) throw new Error(`${arg} needs a value`);
      if (arg === '--map') map = value;
      if (arg === '--ledger') ledger = resolve(value);
      if (arg === '--only') only = [...(only ?? []), ...value.split(',').map(name => name.trim()).filter(Boolean)];
      if (arg === '--explain') explain = value;
      if (arg === '--grace') grace = duration(value, true);
      if (arg === '--interval') interval = duration(value);
      if (arg === '--recent') recent = duration(value);
      continue;
    }
    if (!arg.startsWith('-') && !commandSeen && ['check', 'snapshot', 'watch'].includes(arg)) {
      command = arg as Options['command']; commandSeen = true; continue;
    }
    throw new Error(arg === 'help' ? 'Unknown argument help; use --help' : `Unknown argument ${arg}`);
  }
  if (explain && command !== 'check') throw new Error('--explain is available with check only');
  if (only && command !== 'snapshot') throw new Error('--only is available with snapshot only');
  return { command, map, explain, grace, recent, strict, all, mapOnly, ledger, only, interval, json };
}

async function discover(map?: string, mapOnly = false): Promise<{ tools: InstalledTool[]; notes: string[] }> {
  const output: InstalledTool[] = [];
  const errors: string[] = [];
  for (const finder of mapOnly ? [] : [homebrew, goBinaries, cargo, pipx, scoop]) {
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
  const seen = new Set<string>();
  const notes: string[] = [];
  const label = shown(file);
  for (const tool of output) {
    if (!manualNames.has(tool.name) || seen.has(tool.name)) continue;
    seen.add(tool.name);
    notes.push(`${label} overrides ${tool.evidence.discoverer}'s ${tool.name}\n`);
  }
  const tools = [...output.filter(tool => !manualNames.has(tool.name)), ...overrides];
  if (errors.length) process.stderr.write(errors.map(message => `Discovery: ${message}\n`).join(''));
  return { tools: tools.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version)), notes };
}

interface Run { results: Result[]; live: Result[]; baseline: boolean; snapshot?: string | null; saved?: number; kept?: string[]; rateLimitedUntil?: number }

async function runOnce(options: Options): Promise<Run> {
  const status = progress(process.stderr, detectStyle(process.stderr));
  let live: Result[];
  let overrideNotes: string[] = [];
  let rateLimitedUntil: number | undefined;
  const ledgerPath = options.ledger ?? defaultLedgerPath();
  let ledger = await readLedger(ledgerPath);
  // A --ledger that points nowhere (a typo, or a file that never got
  // committed) would otherwise look like a clean run.
  if (options.ledger && options.command !== 'snapshot' && !ledger) throw new Error(`snapshot file ${shown(ledgerPath)} not found. Create it with: releasedrift snapshot --ledger ${shown(ledgerPath)}`);
  if (ledger && !Object.keys(ledger.releases).length) {
    if (options.ledger && options.command !== 'snapshot') throw new Error(`snapshot file ${shown(ledgerPath)} has no releases in it. Save them with: releasedrift snapshot --ledger ${shown(ledgerPath)}`);
    ledger = undefined;
  }
  try {
    status.update('Reading local inventory');
    const { tools: discovered, notes } = await discover(options.map, options.mapOnly);
    overrideNotes = notes;
    const tools = options.explain ? discovered.filter(tool => tool.name === options.explain) : discovered;
    if (options.explain && !tools.length) throw new Error(`Tool ${options.explain} was not found in local inventory`);
    const token = await authToken();
    const client = new GitHubClient(fetch, token, defaultCachePath());
    const mapped = tools.filter(tool => tool.source).length;
    // Each release can take a few tag lookups, so a big machine can use up
    // the 60 anonymous requests an hour in one scan.
    if (!token && mapped > 30) process.stderr.write(`No GitHub token, so GitHub allows 60 requests an hour and this scan needs ${mapped} or more. Set GITHUB_TOKEN or sign in with gh.\n`);
    status.update(`Checking GitHub releases 0/${mapped}`);
    live = await audit(tools, client, options.grace / 60_000, { strict: options.strict, recentMs: options.recent, snapshotted: new Set(Object.keys(ledger?.releases ?? {})) }, done => status.update(`Checking GitHub releases ${done}/${mapped}`));
    await client.saveCache();
    rateLimitedUntil = client.rateLimitedUntil;
  } finally {
    status.done();
    for (const note of overrideNotes) process.stderr.write(note);
  }
  if (options.command === 'snapshot') {
    const picked = options.only ? live.filter(result => options.only!.includes(result.tool.name)) : live;
    const missing = (options.only ?? []).filter(name => !live.some(result => result.tool.name === name));
    if (missing.length) throw new Error(`--only: ${missing.join(', ')} not found in local inventory`);
    // Map entries and --only name a release on purpose. Saving without one of
    // them would leave a baseline that never covers it.
    const unsaved = picked.filter(result => !savable(result) && (result.tool.evidence.discoverer === 'manual' || options.only && !picked.some(other => other.tool.name === result.tool.name && savable(other))));
    if (unsaved.length) throw new Error(`snapshot not saved:\n${unsaved.map(result => `  ${result.tool.name}: ${result.reasons[0]}`).join('\n')}`);
    // Only --only replaces an entry whose files changed; otherwise the old one
    // stays, so check keeps reporting the change until someone accepts it.
    const compared = ledger ? compareLedger(live, ledger, options.strict) : live;
    const changed = new Set(options.only ? [] : live.filter((_, index) => changedSince(compared[index])));
    const saving = picked.filter(result => !changed.has(result));
    const count = await writeSnapshot(saving, ledgerPath);
    const kept = [...new Set([...changed].map(result => result.tool.name))];
    // Accepted tools are shown as the next check will see them.
    const accepted = options.only ? compareLedger(live, await readLedger(ledgerPath), options.strict) : [];
    const results = applyScope(options.only ? live.map((result, index) => options.only!.includes(result.tool.name) ? accepted[index] : result) : compared, options.strict);
    const total = saving.filter(result => result.tool.source).length;
    if (rateLimitedUntil && count < total) {
      const reset = new Date(rateLimitedUntil);
      const retry = Number.isFinite(reset.getTime()) ? `after ${reset.toISOString()}` : 'when the rate limit resets';
      process.stderr.write(`Saved ${count} of ${total} release snapshots. Run "releasedrift snapshot" again ${retry}.\n`);
      return { results, live, baseline: count > 0, kept, rateLimitedUntil };
    }
    return { results, live, baseline: count > 0, saved: count, kept, rateLimitedUntil };
  }
  const taken = ledger ? Object.values(ledger.releases).map(release => release.captured_at).sort().pop() ?? null : null;
  return { results: applyScope(compareLedger(live, ledger, options.strict), options.strict), live, baseline: !!ledger, snapshot: taken, rateLimitedUntil };
}

const shown = (path: string) => { const rel = relative(process.cwd(), path); return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : path; };

const interactive = () => !!process.stdin.isTTY && !!process.stdout.isTTY && !process.env.CI;

const ansi = (style: Style, open: number, close: number) => (text: string) => style.color ? `\u001b[${open}m${text}\u001b[${close}m` : text;

function saved(count: number, path: string, style: Style): string {
  const tick = ansi(style, 32, 39)(style.unicode ? '✔' : '+');
  return `${tick} Saved ${count} release snapshot${count === 1 ? '' : 's'} to ${shown(path)}\n`;
}

const schedule = (style: Style) => {
  const dim = ansi(style, 2, 22);
  const cyan = ansi(style, 36, 39);
  return `${dim('Next')}  ${cyan('releasedrift check')}${dim(' on a schedule (cron, launchd or CI).')}\n      ${dim('It exits 1 when a release file you installed changes.')}\n`;
};

/** After a first check with no snapshot, offer to save one, or explain the next step. */
async function firstRun(options: Options, live: Result[]): Promise<void> {
  const ledgerPath = options.ledger ?? defaultLedgerPath();
  const releases = live.filter(result => result.release && result.tag).length;
  if (!releases) return;
  if (!interactive()) {
    const style = detectStyle(process.stderr);
    const dim = ansi(style, 2, 22);
    process.stderr.write(`\n${dim('No snapshot yet. Save one with')} ${ansi(style, 36, 39)('releasedrift snapshot')}${dim(', then run')}\n${dim('releasedrift check on a schedule; it exits 1 when a release file you installed changes.')}\n`);
    return;
  }
  const style = detectStyle(process.stdout);
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const ask = `\n${ansi(style, 36, 39)('?')} ${ansi(style, 1, 22)(`Save ${releases === 1 ? 'this release' : `these ${releases} releases`} as your baseline?`)} ${ansi(style, 2, 22)('(y/N)')} `;
    const answer = await prompt.question(ask);
    if (/^y(es)?$/i.test(answer.trim())) {
      const count = await writeSnapshot(live, ledgerPath);
      process.stdout.write(saved(count, ledgerPath, style) + '\n' + schedule(style));
    } else process.stdout.write(ansi(style, 2, 22)('Skipped. Save one later with "releasedrift snapshot".') + '\n');
  } finally { prompt.close(); }
}

/** After an upgrade the new version has no baseline yet; offer to add it. */
async function addNew(options: Options, results: Result[]): Promise<void> {
  const fresh = results.filter(result => result.snapshot === 'missing');
  if (!fresh.length || !interactive()) return;
  const style = detectStyle(process.stdout);
  const ledgerPath = options.ledger ?? defaultLedgerPath();
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const ask = `\n${ansi(style, 36, 39)('?')} ${ansi(style, 1, 22)(`Add ${fresh.length === 1 ? 'this release' : `these ${fresh.length} releases`} to your snapshot?`)} ${ansi(style, 2, 22)('(y/N)')} `;
    if (/^y(es)?$/i.test((await prompt.question(ask)).trim())) process.stdout.write(saved(await writeSnapshot(fresh, ledgerPath), ledgerPath, style));
  } finally { prompt.close(); }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (!options) { process.stdout.write(help); return; }
  if (options === 'version') { process.stdout.write(`${version()}\n`); return; }
  do {
    const { results, live, baseline, snapshot, saved: count, kept = [], rateLimitedUntil } = await runOnce(options);
    process.stdout.write(options.json ? JSON.stringify(results.map(({ release, ...result }) => result), null, 2) + '\n' : options.explain ? explainView(results, detectStyle(process.stdout)) : table(results, detectStyle(process.stdout), options.all, { version: version(), snapshot: options.command === 'snapshot' ? undefined : snapshot ?? null }));
    if (count === 0 && !kept.length && !options.json) process.stderr.write('No releases to save. Snapshot file left unchanged.\n');
    if (count && !options.json) process.stdout.write('\n' + saved(count, options.ledger ?? defaultLedgerPath(), detectStyle(process.stdout)));
    if (kept.length) process.stderr.write(`${options.json ? '' : '\n'}Kept the old snapshot of ${kept.length === 1 ? '1 tool' : `${kept.length} tools`} whose release files changed: ${kept.join(', ')}\nReview with "releasedrift --explain TOOL", then accept with "releasedrift snapshot --only TOOL".\n`);
    if (options.command === 'check' && !baseline && !options.json && !options.explain) await firstRun(options, live);
    if (options.command === 'check' && baseline && !options.json && !options.explain) await addNew(options, results);
    const critical = results.some(result => result.verdict === 'DRIFTED' || result.verdict === 'MISMATCH');
    if (critical) {
      if (options.command === 'watch') process.stderr.write('Release drift detected. Stopping watch.\n');
      process.exitCode = 1;
      return;
    }
    const incomplete = !results.length || results.some(result => result.error);
    if (incomplete) process.exitCode = 2;
    if (options.command !== 'watch') return;
    // Keep watching through errors; after a rate limit, wait until it resets.
    let wait = options.interval;
    if (rateLimitedUntil) wait = Math.max(wait, Math.min(rateLimitedUntil - Date.now() + 5000, 2 * 60 * 60_000));
    if (incomplete) process.stderr.write(`Check incomplete. Trying again at ${new Date(Date.now() + wait).toISOString().slice(11, 16)} UTC.\n`);
    else process.exitCode = 0;
    await new Promise(resolve => setTimeout(resolve, wait));
  } while (true);
}

main().catch(error => { process.stderr.write(`releasedrift: ${error.message}\n`); process.exitCode = 2; });
