import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import type { Asset, AssetChange, AssetState, Result, Signal } from './types.js';
import { tagCandidates, withoutDrift } from './audit.js';

export interface LedgerAsset { name: string; id?: number; digest?: string | null; created_at?: string | null; updated_at?: string | null }
export interface LedgerRelease { captured_at: string; assets: LedgerAsset[] }
export interface Ledger { version: 1; releases: Record<string, LedgerRelease> }

export const defaultLedgerPath = () => join(process.env.RELEASEDRIFT_HOME || join(homedir(), '.releasedrift'), 'ledger.json');
/** owner/repo@tag. GitHub names are case-insensitive, so owner and repo are lowercased. */
export const ledgerKey = (owner: string, repo: string, tag: string) => `${owner}/${repo}`.toLowerCase() + `@${tag}`;
export const releaseKey = (result: Result) => ledgerKey(result.tool.source!.owner, result.tool.source!.repo, result.tag!);

/** Older ledgers kept the case from wherever the name came from. */
function normalize(ledger: Ledger): Ledger {
  const releases: Ledger['releases'] = {};
  for (const [key, release] of Object.entries(ledger.releases)) {
    const at = key.indexOf('@');
    releases[at < 0 ? key : key.slice(0, at).toLowerCase() + key.slice(at)] = release;
  }
  return { ...ledger, releases };
}

export async function readLedger(path = defaultLedgerPath()): Promise<Ledger | undefined> {
  try {
    const data = JSON.parse(await readFile(path, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.version !== 1) {
      throw new Error('Unsupported ledger format');
    }
    if (!data.releases || typeof data.releases !== 'object' || Array.isArray(data.releases)) {
      throw new Error('releases must be an object');
    }
    for (const [key, release] of Object.entries(data.releases)) {
      if (!release || typeof release !== 'object' || Array.isArray(release)) {
        throw new Error(`release "${key}" must be an object`);
      }
      const assets = (release as Record<string, unknown>).assets;
      if (!Array.isArray(assets)) {
        throw new Error(`release "${key}" assets must be an array`);
      }
      for (const asset of assets) {
        if (!asset || typeof asset !== 'object' || Array.isArray(asset) || typeof (asset as Record<string, unknown>).name !== 'string') {
          throw new Error(`release "${key}" contains an invalid asset entry`);
        }
      }
    }
    return normalize(data);
  } catch (error: any) {
    if (error?.code === 'ENOENT') return undefined;
    throw new Error(`Could not read ledger ${path}: ${error.message}`);
  }
}

/** Whether writeSnapshot can save this result. */
export const savable = (result: Result) => !!result.release && !!result.tool.source && !!result.tag && Array.isArray(result.release.assets);

export async function writeSnapshot(results: Result[], path = defaultLedgerPath()): Promise<number> {
  const ledger = await readLedger(path) ?? { version: 1 as const, releases: {} };
  let count = 0;
  for (const result of results) {
    if (!savable(result)) continue;
    ledger.releases[releaseKey(result)] = {
      captured_at: new Date().toISOString(),
      assets: result.release!.assets!.map(({ name, id, digest, created_at, updated_at }) => ({ name, id, digest, created_at, updated_at }))
    };
    count++;
  }
  if (!count) return 0;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(ledger, null, 2) + '\n', { mode: 0o600 });
  await rename(temporary, path);
  return count;
}

const state = (asset: LedgerAsset | Asset): AssetState => ({ id: asset.id ?? null, digest: asset.digest ?? null, created_at: asset.created_at ?? null, updated_at: asset.updated_at ?? null });

/** One change per asset, with the snapshot and live values side by side. */
function changes(oldAssets: LedgerAsset[], liveAssets: Asset[], snapshotAt?: string): AssetChange[] {
  const old = new Map(oldAssets.map(asset => [asset.name, asset]));
  const live = new Map(liveAssets.map(asset => [asset.name, asset]));
  const found: AssetChange[] = [];
  const at = snapshotAt ? { snapshot_at: snapshotAt } : {};
  for (const [name, before] of old) {
    const now = live.get(name);
    if (!now) { found.push({ asset: name, type: 'removed', fields: [], ...at, before: state(before) }); continue; }
    const fields = (['digest', 'id', 'created_at', 'updated_at'] as const).filter(field => before[field] != null && before[field] !== now[field]);
    if (!fields.length) continue;
    // A new ID or creation time means the file was deleted and uploaded again.
    const type = fields.some(field => field === 'id' || field === 'created_at' || field === 'digest') ? 'replaced' : 'modified';
    found.push({ asset: name, type, fields, ...at, before: state(before), after: state(now) });
  }
  for (const [name, now] of live) if (!old.has(name)) found.push({ asset: name, type: 'added', fields: [], ...at, after: state(now) });
  return found;
}

const when = (value?: string | null) => value ? value.replace(/^(\d{4}-\d\d-\d\d)T(\d\d:\d\d).*$/, '$1 $2 UTC') : 'an unknown time';
const short = (digest?: string | null) => digest ? digest.replace(/^(sha256:)?([0-9a-f]{12})[0-9a-f]+$/i, (_, prefix = '', head) => `${prefix}${head}…`) : 'none';

/** "asset: what happened", so --explain can show the asset and its story on separate lines. */
export function describe(change: AssetChange): string {
  const since = change.snapshot_at ? ` (snapshot ${when(change.snapshot_at).slice(0, 10)})` : '';
  if (change.type === 'removed') return `${change.asset}: removed since snapshot${since}`;
  if (change.type === 'added') return `${change.asset}: added on ${when(change.after?.created_at ?? change.after?.updated_at)}${since}`;
  const verb = change.type === 'replaced' ? 'replaced' : 'metadata changed';
  // GitHub's timestamps only say when it happened if they changed too.
  const dated = change.fields.includes('updated_at') || change.fields.includes('created_at');
  const parts = [dated ? `${verb} on ${when(change.after?.updated_at ?? change.after?.created_at)}${since}` : `${verb} after the snapshot${since}; GitHub's timestamps did not change`];
  if (change.fields.includes('digest')) parts.push(`digest ${short(change.before?.digest)} → ${short(change.after?.digest)}`);
  else if (change.after?.digest == null && change.before?.digest) parts.push('new digest unavailable');
  const other = change.fields.filter(field => field === 'id');
  if (other.length) parts.push(`asset ID ${change.before?.id} → ${change.after?.id}`);
  return `${change.asset}: ${parts.join('; ')}`;
}

/**
 * Whether files in this release were replaced, removed or added since the
 * snapshot. Saving over such an entry would throw away the evidence. A label
 * edit on the same upload is not worth keeping an old entry for.
 */
export const changedSince = (result: Result) => result.signals.some(({ change }) => change && (change.type !== 'modified' || change.before?.id == null));

const lateNotes = {
  'in-snapshot': 'already in the snapshot',
  'metadata-only': 'only metadata changed since the snapshot',
  'added-file': 'new since the snapshot'
};

/**
 * A late upload is a guess that a file was swapped. For a release in the
 * snapshot the comparison answers that, so only files it says were replaced
 * keep their late-upload signal.
 */
function settleLate(result: Result, saved: LedgerAsset[], differences: AssetChange[]): Result {
  const before = new Map(saved.map(asset => [asset.name, asset]));
  const changed = new Map(differences.map(change => [change.asset, change.type]));
  const settled = new Map<string, string>();
  const signals = result.signals.map(signal => {
    if (signal.kind !== 'late-update' || signal.informational || !signal.asset) return signal;
    const type = changed.get(signal.asset);
    if (type === 'replaced') return signal;
    const old = before.get(signal.asset);
    // Without an ID and time in the snapshot there is nothing to compare with.
    if (type !== 'added' && (old?.id == null || old.updated_at == null)) return signal;
    const scope = type === 'added' ? 'added-file' : type === 'modified' ? 'metadata-only' : 'in-snapshot';
    const detail = `${signal.detail}; ${lateNotes[scope]}, not counted as drift`;
    settled.set(signal.detail, detail);
    return { ...signal, detail, confidence: 'low' as const, informational: true, scope } satisfies Signal;
  });
  if (!settled.size) return result;
  const reasons = result.reasons.map(reason => settled.get(reason) ?? reason);
  if (result.verdict !== 'DRIFTED' || signals.some(signal => !signal.informational)) return { ...result, signals, reasons };
  const { verdict, reason } = withoutDrift(result.release!, 'no files replaced since the snapshot');
  return { ...result, verdict, confidence: undefined, signals, reasons: [reason, ...reasons] };
}

export function compareLedger(results: Result[], ledger?: Ledger, strict = false): Result[] {
  return results.map(live => {
    let result = live;
    if (!ledger) return { ...result, unchecked: [...result.unchecked, 'no local snapshot; run releasedrift snapshot to establish a baseline'] };
    if (result.error || !result.tool.source) return result;
    const source = result.tool.source;
    const key = (tag: string) => ledgerKey(source.owner, source.repo, tag);
    // Tags in the snapshot are asked first, so if one is here but did not
    // answer, that release is gone, even if another spelling of the tag did.
    const saved = tagCandidates(result.tool).find(tag => ledger.releases[key(tag)]);
    if (saved && (!result.release || result.tag !== saved)) {
      const before = ledger.releases[key(saved)];
      const instead = result.release && result.tag ? `; tag ${result.tag} answers instead` : '; GitHub returns 404 for this tag';
      const detail = `${saved}: release deleted since snapshot (snapshot ${when(before.captured_at).slice(0, 10)})${instead}`;
      return { ...result, tag: saved, verdict: 'DRIFTED', confidence: 'high', snapshot: 'covered', signals: [{ kind: 'release-deleted', detail, confidence: 'high' }, ...result.signals], reasons: [detail, ...result.reasons], checked: [...result.checked, 'release still exists, compared with local snapshot'] };
    }
    if (!result.release || !result.tag) return result;
    const before = ledger.releases[releaseKey(result)];
    if (!before) return { ...result, snapshot: 'missing', unchecked: [...result.unchecked, 'no local snapshot for this release'] };
    const checked = [...result.checked, 'local snapshot asset names, IDs, digests and timestamps'];
    const differences = changes(before.assets, result.release.assets ?? [], before.captured_at);
    if (!strict) result = settleLate(result, before.assets, differences);
    if (!differences.length) return { ...result, snapshot: 'covered', checked };
    // A new file or a label edit cannot change a file you already have, so
    // those are shown but only fail the check with --strict.
    const signals: Signal[] = differences.map(change => {
      const scope = strict ? undefined : change.type === 'added' ? 'added-file' as const : change.type === 'modified' ? 'metadata-only' as const : undefined;
      return { kind: 'snapshot-change', asset: change.asset, detail: describe(change), confidence: 'high', change, ...(scope ? { informational: true, scope } : {}) };
    });
    const all = [...signals, ...result.signals];
    const reasons = [...signals.map(signal => signal.detail), ...result.reasons];
    if (signals.some(signal => !signal.informational)) return { ...result, snapshot: 'covered', verdict: result.verdict === 'MISMATCH' ? 'MISMATCH' : 'DRIFTED', confidence: 'high', signals: all, reasons, checked };
    if (result.verdict === 'DRIFTED' || result.verdict === 'MISMATCH' || !signals.some(signal => signal.scope === 'added-file')) return { ...result, snapshot: 'covered', signals: all, reasons, checked };
    return { ...result, snapshot: 'covered', verdict: 'CHANGED', confidence: undefined, signals: all, reasons: ['New files were added to the release since the snapshot; the files that were already there did not change', ...reasons], checked };
  });
}
