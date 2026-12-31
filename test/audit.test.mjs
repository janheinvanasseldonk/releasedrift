import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, chmod } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assess, audit, tagCandidates } from '../dist/audit.js';
import { GitHubClient } from '../dist/github.js';
import { changedSince, compareLedger, readLedger, writeSnapshot } from '../dist/ledger.js';
import { parseHomebrew } from '../dist/discoverers/homebrew.js';
import { tagTemplate } from '../dist/discoverers/shared.js';
import { parseGoBuildInfo } from '../dist/discoverers/go.js';
import { parseCargo } from '../dist/discoverers/cargo.js';
import { parseMap } from '../dist/discoverers/manual.js';

const release = JSON.parse(await readFile(new URL('./fixtures/release.json', import.meta.url), 'utf8'));
const ovhStyle = JSON.parse(await readFile(new URL('./fixtures/ovh-style-release.json', import.meta.url), 'utf8'));
const goreleaserGrace = JSON.parse(await readFile(new URL('./fixtures/goreleaser-grace-release.json', import.meta.url), 'utf8'));
// A clock a few days after the fixtures' dates, so their late uploads count as recent.
const soon = { now: Date.parse('2026-10-25T00:00:00Z') };
const tool = { name: 'tool', version: '1.2.3', source: { owner: 'acme', repo: 'tool' }, evidence: { discoverer: 'manual', detail: 'test' } };
const copy = () => structuredClone(release);

test('reports mutable releases and missing metadata honestly', () => {
  assert.equal(assess(tool, copy()).verdict, 'UNPROTECTED');
  const missing = copy();
  delete missing.published_at;
  delete missing.assets[0].digest;
  assert.equal(assess(tool, missing).verdict, 'UNPROTECTED');
  assert.match(assess(tool, missing).unchecked.join(' '), /published_at missing/);
  assert.match(assess(tool, missing).unchecked.join(' '), /digest unavailable/);
});

test('detects late updates and a different uploader', () => {
  const late = copy();
  late.assets[0].updated_at = '2026-10-19T10:11:01Z';
  assert.equal(assess(tool, late, 10, soon).verdict, 'DRIFTED');
  assert.equal(assess(tool, late, 10, soon).confidence, 'medium');
  assert.equal(assess(tool, late, 12, soon).verdict, 'UNPROTECTED');
  const uploader = copy();
  uploader.assets[0].uploader.login = 'stranger';
  const uploaderOnly = assess(tool, uploader);
  assert.equal(uploaderOnly.verdict, 'UNPROTECTED');
  assert.equal(uploaderOnly.signals[0].kind, 'different-uploader');
  assert.equal(uploaderOnly.signals[0].confidence, 'low');
  assert.match(uploaderOnly.reasons.join(' '), /uploaded by stranger/);
  const lateBot = copy();
  lateBot.assets[0].updated_at = '2026-10-19T10:11:01Z';
  lateBot.assets[0].uploader.login = 'github-actions[bot]';
  assert.equal(assess(tool, lateBot, 10, soon).verdict, 'DRIFTED');
  assert.equal(assess(tool, lateBot, 10, soon).confidence, 'medium');
  const lateHuman = copy();
  lateHuman.assets[0].updated_at = '2026-10-19T10:11:01Z';
  lateHuman.assets[0].uploader.login = 'stranger';
  assert.equal(assess(tool, lateHuman, 10, soon).confidence, 'high');
});

test('OVH-style replacement weeks after publish is high confidence DRIFTED', () => {
  const result = assess({ ...tool, version: 'v0.15.0' }, ovhStyle, 10, soon);
  assert.equal(result.verdict, 'DRIFTED');
  assert.equal(result.confidence, 'high');
  assert.deepEqual(result.signals.map(signal => signal.kind), ['late-update', 'different-uploader']);
  assert.equal(result.signals[0].confidence, 'high');
});

test('re-upload inside the grace window has no drift signal', () => {
  const result = assess(tool, goreleaserGrace);
  assert.equal(result.verdict, 'OK');
  assert.equal(result.signals.length, 0);
});

test('compares Homebrew hash only with the matching asset URL', () => {
  const brew = { ...tool, evidence: { discoverer: 'homebrew', detail: 'test', assetUrl: release.assets[0].browser_download_url, sha256: 'b'.repeat(64) } };
  assert.equal(assess(brew, copy()).verdict, 'MISMATCH');
  brew.evidence.assetUrl = 'https://github.com/acme/tool/archive/v1.2.3.tar.gz';
  assert.equal(assess(brew, copy()).verdict, 'UNPROTECTED');
  const archive = copy();
  archive.assets[0].browser_download_url = brew.evidence.assetUrl;
  assert.equal(assess(brew, archive).verdict, 'UNPROTECTED');
});

test('reports immutable metadata without claiming byte verification', () => {
  const immutable = copy();
  immutable.immutable = true;
  const result = assess(tool, immutable);
  assert.equal(result.verdict, 'OK');
  assert.match(result.unchecked.join(' '), /installed binary bytes not hashed/);
});

test('GitHub client makes one tag request and shares duplicates', async () => {
  const paths = [];
  const request = async (url, init) => {
    const path = new URL(url).pathname;
    paths.push(path);
    assert.equal(init.headers.Authorization, 'Bearer test-token');
    return new Response(JSON.stringify(release), { status: 200 });
  };
  const client = new GitHubClient(request, 'test-token');
  const results = await audit([tool, tool], client);
  assert.equal(results[0].verdict, 'UNPROTECTED');
  assert.equal(paths.length, 1);
  assert.equal(paths[0], '/repos/acme/tool/releases/tags/1.2.3');
});

test('ETag cache sends conditional request and accepts 304', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'releasedrift-etag-'));
  const path = join(dir, 'cache.json');
  const requests = [];
  const request = async (_url, init) => {
    requests.push(init.headers);
    return requests.length === 1
      ? new Response(JSON.stringify(release), { status: 200, headers: { etag: '"abc"' } })
      : new Response(null, { status: 304 });
  };
  const first = new GitHubClient(request, 'test-token', path);
  assert.equal((await first.release(tool.source, 'v1.2.3')).tag_name, 'v1.2.3');
  await first.saveCache();
  const second = new GitHubClient(request, 'test-token', path);
  assert.equal((await second.release(tool.source, 'v1.2.3')).tag_name, 'v1.2.3');
  assert.equal(requests[1]['If-None-Match'], '"abc"');
});

test('rate limit error is explicit and marks the result incomplete', async () => {
  const request = async () => new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1790000000' } });
  const result = (await audit([tool], new GitHubClient(request, '')))[0];
  assert.equal(result.verdict, 'UNKNOWN');
  assert.equal(result.error, true);
  assert.match(result.reasons[0], /rate limit reached/);
  assert.match(result.reasons[0], /GITHUB_TOKEN/);
});

test('authentication prefers GITHUB_TOKEN and falls back to gh auth token', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'releasedrift-gh-'));
  const command = join(dir, 'gh');
  await writeFile(command, '#!/bin/sh\nprintf "fixture-token\\n"\n');
  await chmod(command, 0o755);
  const args = ['--input-type=module', '-e', 'import {authToken} from "./dist/github.js"; process.stdout.write(await authToken())'];
  const base = { ...process.env, PATH: dir };
  const fromEnv = spawnSync(process.execPath, args, { env: { ...base, GITHUB_TOKEN: 'env-token' }, encoding: 'utf8' });
  assert.equal(fromEnv.stdout, 'env-token');
  // The stand-in gh is a shell script, which Windows cannot run directly.
  if (process.platform === 'win32') return;
  const fromGh = spawnSync(process.execPath, args, { env: { ...base, GITHUB_TOKEN: '' }, encoding: 'utf8' });
  assert.equal(fromGh.stdout, 'fixture-token');
});

test('audit limits concurrent GitHub requests', async () => {
  let active = 0;
  let peak = 0;
  const client = { release: async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active--;
    return release;
  } };
  await audit(Array.from({ length: 20 }, (_, i) => ({ ...tool, name: `tool-${i}` })), client);
  assert.equal(peak, 4);
});

test('snapshot detects digest changes and removed assets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'releasedrift-test-'));
  const path = join(dir, 'ledger.json');
  await writeSnapshot([assess(tool, copy())], path);
  const ledger = await readLedger(path);
  const changed = copy();
  changed.assets[0].digest = `sha256:${'b'.repeat(64)}`;
  assert.equal(compareLedger([assess(tool, changed)], ledger)[0].verdict, 'DRIFTED');
  const removed = copy();
  removed.assets = [];
  assert.equal(compareLedger([assess(tool, removed)], ledger)[0].verdict, 'DRIFTED');
});

test('discoverers parse local metadata without network', async () => {
  const url = release.assets[0].browser_download_url;
  const brew = parseHomebrew({ formulae: [{ name: 'tool', versions: { stable: '1.2.3' }, installed: [{ version: '1.2.3' }], urls: { stable: { url, checksum: 'a'.repeat(64) } } }], casks: [{ token: 'older', version: '2.0.0', installed: '1.0.0', url, sha256: 'b'.repeat(64) }] });
  assert.equal(brew[0].evidence.sha256, 'a'.repeat(64));
  assert.equal(brew[1].version, '1.0.0');
  assert.equal(brew[1].evidence.sha256, undefined);
  assert.equal(parseGoBuildInfo('tool', 'tool: go1.23\n\tpath\tgithub.com/acme/tool/cmd/tool\n\tmod\tgithub.com/acme/tool\tv1.2.3\n').source.repo, 'tool');
  const cargo = await parseCargo({ installs: { 'tool 1.2.3 (git+https://github.com/acme/tool#abc)': {} } }, tmpdir());
  assert.equal(cargo[0].source.owner, 'acme');
  assert.equal(parseMap('tool: acme/tool@v1.2.3\n', 'map.yml')[0].version, 'v1.2.3');
});

test('tag candidates cover prefix forms, Homebrew revisions and URL patterns', () => {
  const brew = (version, extra = {}) => ({ name: 'x', version, source: { owner: 'o', repo: 'r' }, evidence: { discoverer: 'homebrew', detail: 'test', ...extra } });
  assert.deepEqual(tagCandidates(tool), ['1.2.3']);
  assert.deepEqual(tagCandidates(brew('1.5.7_1')), ['v1.5.7', '1.5.7']);
  assert.deepEqual(tagCandidates(brew('v2.0.0')), ['v2.0.0', '2.0.0']);
  assert.deepEqual(tagCandidates(brew('3.6.1', { tagTemplate: 'openssl-{version}' })), ['openssl-3.6.1', 'v3.6.1', '3.6.1']);
  assert.deepEqual(tagCandidates(brew('1.17.0', { releaseTag: 'v1.17.0' })), ['v1.17.0', '1.17.0']);
  assert.equal(tagTemplate('https://github.com/openssl/openssl/releases/download/openssl-3.6.2/openssl-3.6.2.tar.gz', '3.6.2'), 'openssl-{version}');
  assert.equal(tagTemplate('https://github.com/libevent/libevent/archive/refs/tags/release-2.1.12-stable.tar.gz', '2.1.12'), 'release-{version}-stable');
  assert.equal(tagTemplate('https://example.com/x.tar.gz', '1.0'), undefined);
});

test('audit falls back to the other tag form and caches the miss', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'releasedrift-fallback-'));
  const path = join(dir, 'cache.json');
  const urls = [];
  const request = async url => {
    urls.push(String(url));
    return String(url).endsWith('/tags/1.2.3')
      ? new Response(JSON.stringify({ ...release, tag_name: '1.2.3' }), { status: 200, headers: { etag: '"x"' } })
      : new Response(null, { status: 404 });
  };
  const brewTool = { ...tool, evidence: { discoverer: 'homebrew', detail: 'test' } };
  const client = new GitHubClient(request, 'token', path);
  const result = (await audit([brewTool], client))[0];
  await client.saveCache();
  assert.equal(result.tag, '1.2.3');
  assert.notEqual(result.verdict, 'UNKNOWN');
  assert.match(result.checked.join(' '), /found after trying v1\.2\.3/);
  const cache = JSON.parse(await readFile(path, 'utf8'));
  assert.ok(cache.misses['/repos/acme/tool/releases/tags/v1.2.3']);
  urls.length = 0;
  await audit([brewTool], new GitHubClient(request, 'token', path));
  assert.deepEqual(urls.map(url => url.split('/tags/')[1]), ['1.2.3']);
});

test('audit reports every tag it tried when none exists', async () => {
  const request = async () => new Response(null, { status: 404 });
  const result = (await audit([{ ...tool, evidence: { discoverer: 'homebrew', detail: 'test' } }], new GitHubClient(request, '')))[0];
  assert.equal(result.verdict, 'UNKNOWN');
  assert.match(result.reasons[0], /v1\.2\.3, 1\.2\.3/);
  assert.equal(result.error, undefined);
});

test('old late uploads are notes unless strict', () => {
  const later = { now: Date.parse('2026-12-19T00:00:00Z') };
  const result = assess({ ...tool, version: 'v0.15.0' }, ovhStyle, 10, later);
  assert.equal(result.verdict, 'UNPROTECTED');
  assert.equal(result.confidence, undefined);
  assert.equal(result.signals[0].kind, 'late-update');
  assert.equal(result.signals[0].informational, true);
  assert.match(result.reasons.join(' '), /historical, not counted as drift/);
  const strict = assess({ ...tool, version: 'v0.15.0' }, ovhStyle, 10, { ...later, strict: true });
  assert.equal(strict.verdict, 'DRIFTED');
  assert.equal(strict.confidence, 'high');
  const wide = assess({ ...tool, version: 'v0.15.0' }, ovhStyle, 10, { ...later, recentMs: 90 * 24 * 60 * 60_000 });
  assert.equal(wide.verdict, 'DRIFTED');
});

test('a dropped connection is retried once', async () => {
  let calls = 0;
  const request = async () => {
    calls++;
    if (calls === 1) throw new TypeError('fetch failed');
    return new Response(JSON.stringify(release), { status: 200 });
  };
  assert.equal((await new GitHubClient(request, 'token').release(tool.source, 'v1.2.3')).tag_name, 'v1.2.3');
  assert.equal(calls, 2);
  const failing = async () => { throw new TypeError('fetch failed'); };
  const result = (await audit([tool], new GitHubClient(failing, 'token')))[0];
  assert.match(result.reasons[0], /Network error reaching api\.github\.com/);
});

test('a swapped asset is described with its new upload time and old and new digest', async () => {
  const { compareLedger } = await import('../dist/ledger.js');
  const tool = { name: 'cli', version: '1.0', source: { owner: 'o', repo: 'cli' }, evidence: { discoverer: 'manual', detail: 'x' } };
  const before = { name: 'cli.zip', id: 1, digest: 'sha256:' + '1'.repeat(64), created_at: '2026-10-01T10:00:00Z', updated_at: '2026-10-01T10:00:00Z' };
  const now = { name: 'cli.zip', id: 2, digest: 'sha256:' + '2'.repeat(64), created_at: '2026-10-19T09:00:00Z', updated_at: '2026-10-19T09:01:00Z' };
  const live = [{ tool, tag: 'v1.0', verdict: 'UNPROTECTED', reasons: [], checked: [], unchecked: [], signals: [], release: { tag_name: 'v1.0', assets: [now, { name: 'new.zip', id: 3, created_at: '2026-10-19T09:02:00Z', updated_at: '2026-10-19T09:02:00Z' }] } }];
  const ledger = { version: 1, releases: { 'o/cli@v1.0': { captured_at: '2026-10-02T00:00:00Z', assets: [before] } } };
  const [result] = compareLedger(live, ledger);
  assert.equal(result.verdict, 'DRIFTED');
  assert.equal(result.signals[0].detail, 'cli.zip: replaced on 2026-10-19 09:01 UTC (snapshot 2026-10-02); digest sha256:111111111111… → sha256:222222222222…; asset ID 1 → 2');
  assert.deepEqual(result.signals[0].change.fields, ['digest', 'id', 'created_at', 'updated_at']);
  assert.equal(result.signals[1].change.type, 'added');
  const { detail } = await import('../dist/render.js');
  // The added file is a note; only the replaced one fails the check.
  assert.equal(detail(result), '1 asset replaced since snapshot, last on 2026-10-19 · high confidence');
  assert.equal(result.signals.find(signal => signal.change?.type === 'added').scope, 'added-file');
});

test('new files and label edits are notes; --strict still counts them', async () => {
  const { compareLedger } = await import('../dist/ledger.js');
  const tool = { name: 'cli', version: '1.0', source: { owner: 'o', repo: 'cli' }, evidence: { discoverer: 'manual', detail: 'x' } };
  const asset = { name: 'cli.zip', id: 1, digest: 'sha256:' + '1'.repeat(64), created_at: '2026-10-01T10:00:00Z', updated_at: '2026-10-01T10:00:00Z' };
  const ledger = { version: 1, releases: { 'o/cli@v1.0': { captured_at: '2026-10-02T00:00:00Z', assets: [asset] } } };
  const live = assets => [{ tool, tag: 'v1.0', verdict: 'UNPROTECTED', reasons: [], checked: [], unchecked: [], signals: [], release: { tag_name: 'v1.0', assets } }];
  const added = [asset, { name: 'cli.zip.sig', id: 2, created_at: '2026-10-10T00:00:00Z', updated_at: '2026-10-10T00:00:00Z' }];
  assert.equal(compareLedger(live(added), ledger)[0].verdict, 'CHANGED');
  assert.equal(compareLedger(live(added), ledger, true)[0].verdict, 'DRIFTED');
  const relabelled = [{ ...asset, updated_at: '2026-10-11T00:00:00Z' }];
  const [label] = compareLedger(live(relabelled), ledger);
  assert.equal(label.verdict, 'UNPROTECTED');
  assert.equal(label.signals[0].scope, 'metadata-only');
  assert.equal(compareLedger(live(relabelled), ledger, true)[0].verdict, 'DRIFTED');
});

test('a release republished under another spelling of its tag is drift', async () => {
  const { compareLedger } = await import('../dist/ledger.js');
  const tool = { name: 'cli', version: '1.0', source: { owner: 'o', repo: 'cli' }, evidence: { discoverer: 'go', detail: 'x', install: 'source' } };
  const ledger = { version: 1, releases: { 'o/cli@v1.0': { captured_at: '2026-10-02T00:00:00Z', assets: [] } } };
  const live = [{ tool, tag: '1.0', verdict: 'UNPROTECTED', reasons: [], checked: [], unchecked: [], signals: [], release: { tag_name: '1.0', assets: [] } }];
  const [result] = compareLedger(live, ledger);
  assert.equal(result.verdict, 'DRIFTED');
  assert.equal(result.tag, 'v1.0');
  assert.match(result.reasons[0], /^v1\.0: release deleted since snapshot \(snapshot 2026-10-02\); tag 1\.0 answers instead$/);
});

test('snapshotted tags are asked first', async () => {
  const asked = [];
  const client = { release: async (_source, tag) => { asked.push(tag); return { tag_name: tag, immutable: true, published_at: '2026-01-01T00:00:00Z', author: { login: 'a' }, assets: [] }; } };
  const tool = { name: 'cli', version: '1.0', source: { owner: 'o', repo: 'cli' }, evidence: { discoverer: 'go', detail: 'x' } };
  const [result] = await audit([tool], client, 10, { snapshotted: new Set(['o/cli@1.0']) });
  assert.deepEqual(asked, ['1.0']);
  assert.equal(result.tag, '1.0');
});

test('a renamed repository says where it moved instead of a network error', async () => {
  const fetch = async url => String(url).includes('/repositories/42')
    ? new Response(JSON.stringify({ full_name: 'newowner/tool' }), { status: 200 })
    : new Response(null, { status: 301, headers: { location: 'https://api.github.com/repositories/42/releases/tags/v1.0' } });
  const tool = { name: 'tool', version: 'v1.0', source: { owner: 'old', repo: 'tool' }, evidence: { discoverer: 'manual', detail: 'x' } };
  const [result] = await audit([tool], new GitHubClient(fetch, 'token'));
  assert.equal(result.error, true);
  assert.equal(result.reasons[0], 'GitHub repository old/tool moved to newowner/tool. Update the map or reinstall the tool from the new name.');
});

test('snapshot keys ignore upper and lower case in owner and repo', async () => {
  const { compareLedger } = await import('../dist/ledger.js');
  const dir = await mkdtemp(join(tmpdir(), 'releasedrift-case-'));
  const file = join(dir, 'ledger.json');
  const asset = { name: 'a.zip', id: 1, digest: 'sha256:' + '1'.repeat(64) };
  await writeFile(file, JSON.stringify({ version: 1, releases: { 'Acme/Tool@v1.0': { captured_at: '2026-10-02T00:00:00Z', assets: [asset] } } }));
  const { readLedger } = await import('../dist/ledger.js');
  const ledger = await readLedger(file);
  assert.ok(ledger.releases['acme/tool@v1.0']);
  const tool = { name: 'tool', version: 'v1.0', source: { owner: 'acme', repo: 'tool' }, evidence: { discoverer: 'manual', detail: 'x' } };
  const [result] = compareLedger([{ tool, tag: 'v1.0', verdict: 'OK', reasons: [], checked: [], unchecked: [], signals: [], release: { tag_name: 'v1.0', assets: [{ ...asset, id: 2 }] } }], ledger);
  assert.equal(result.verdict, 'DRIFTED');
});

test('a snapshot change does not downgrade a hash mismatch', () => {
  const asset = { name: 'cli.zip', id: 2, digest: 'sha256:' + '2'.repeat(64), created_at: '2026-10-01T10:00:00Z', updated_at: '2026-10-01T10:00:00Z' };
  const ledger = { version: 1, releases: { 'acme/tool@v1.2.3': { captured_at: '2026-10-02T00:00:00Z', assets: [{ ...asset, id: 1, digest: 'sha256:' + '1'.repeat(64) }] } } };
  const detail = 'cli.zip: Homebrew pinned SHA-256 differs from current GitHub digest';
  const live = [{ tool: { ...tool, version: 'v1.2.3' }, tag: 'v1.2.3', verdict: 'MISMATCH', reasons: [detail], checked: [], unchecked: [], signals: [{ kind: 'homebrew-mismatch', asset: 'cli.zip', detail, confidence: 'high' }], release: { tag_name: 'v1.2.3', assets: [asset] } }];
  const [result] = compareLedger(live, ledger);
  assert.equal(result.verdict, 'MISMATCH');
  assert.deepEqual(result.signals.map(signal => signal.kind), ['snapshot-change', 'homebrew-mismatch']);
});

test('a late upload already in the snapshot is a note; --strict still counts it', async () => {
  const { detail } = await import('../dist/render.js');
  const { applyScope } = await import('../dist/scope.js');
  const late = copy();
  late.assets[0] = { ...late.assets[0], id: 7, created_at: '2026-10-19T12:00:00Z', updated_at: '2026-10-19T12:00:01Z' };
  const snapshotOf = value => ({ version: 1, releases: { 'acme/tool@v1.2.3': { captured_at: '2026-10-20T00:00:00Z', assets: structuredClone(value.assets) } } });
  const ledger = snapshotOf(late);
  const compare = (value, strict = false, saved = ledger) => applyScope(compareLedger([assess(tool, value, 10, { ...soon, strict })], saved, strict), strict)[0];
  assert.equal(assess(tool, late, 10, soon).verdict, 'DRIFTED');

  const accepted = compare(late);
  assert.equal(accepted.verdict, 'UNPROTECTED');
  assert.equal(accepted.confidence, undefined);
  const [signal] = accepted.signals.filter(item => item.kind === 'late-update');
  assert.equal(signal.informational, true);
  assert.equal(signal.scope, 'in-snapshot');
  assert.match(accepted.reasons.join(' '), /already in the snapshot, not counted as drift/);
  assert.equal(detail(accepted), 'mutable release');
  assert.equal(compare(late, true).verdict, 'DRIFTED');

  const immutable = { ...late, immutable: true };
  assert.equal(compare(immutable).verdict, 'OK');
  assert.equal(compare(immutable).reasons[0], 'Release reports immutable; no files replaced since the snapshot');

  // Replaced again after it was accepted: drift, with the late upload counted.
  const again = structuredClone(late);
  again.assets[0] = { ...again.assets[0], id: 8, digest: 'sha256:' + 'c'.repeat(64), created_at: '2026-10-21T12:00:00Z', updated_at: '2026-10-21T12:00:01Z' };
  const replaced = compare(again);
  assert.equal(replaced.verdict, 'DRIFTED');
  assert.equal(replaced.confidence, 'high');
  assert.equal(replaced.signals.find(item => item.kind === 'late-update').informational, undefined);

  const relabelled = structuredClone(late);
  relabelled.assets[0].updated_at = '2026-10-22T00:00:00Z';
  assert.equal(compare(relabelled).verdict, 'UNPROTECTED');
  assert.equal(compare(relabelled).signals.find(item => item.kind === 'late-update').scope, 'metadata-only');

  // A snapshot without IDs and times cannot show that the file is the same one.
  const bare = snapshotOf(late);
  bare.releases['acme/tool@v1.2.3'].assets = late.assets.map(({ name }) => ({ name }));
  assert.equal(compare(late, false, bare).verdict, 'DRIFTED');
});

test('a file uploaded late after the snapshot is CHANGED, not DRIFTED', async () => {
  const { detail } = await import('../dist/render.js');
  const before = copy();
  const ledger = { version: 1, releases: { 'acme/tool@v1.2.3': { captured_at: '2026-10-20T00:00:00Z', assets: structuredClone(before.assets) } } };
  const after = copy();
  after.assets.push({ ...after.assets[0], id: 99, name: 'tool.sig', created_at: '2026-10-22T00:00:00Z', updated_at: '2026-10-22T00:00:01Z' });
  const live = strict => [assess(tool, after, 10, { ...soon, strict })];
  assert.equal(live(false)[0].verdict, 'DRIFTED');
  const [result] = compareLedger(live(false), ledger);
  assert.equal(result.verdict, 'CHANGED');
  assert.equal(detail(result), '1 asset added since snapshot, last on 2026-10-22 · existing files unchanged');
  assert.equal(compareLedger(live(true), ledger, true)[0].verdict, 'DRIFTED');
});

test('a hash mismatch stays when the late upload is already in the snapshot', () => {
  const late = copy();
  late.assets[0] = { ...late.assets[0], id: 7, browser_download_url: 'https://github.com/acme/tool/releases/download/v1.2.3/tool.zip', digest: 'sha256:' + '2'.repeat(64), created_at: '2026-10-19T12:00:00Z', updated_at: '2026-10-19T12:00:01Z' };
  const pinned = { ...tool, evidence: { discoverer: 'homebrew', detail: 'test', assetUrl: late.assets[0].browser_download_url, sha256: '1'.repeat(64) } };
  const ledger = { version: 1, releases: { 'acme/tool@v1.2.3': { captured_at: '2026-10-20T00:00:00Z', assets: structuredClone(late.assets) } } };
  const [result] = compareLedger([assess(pinned, late, 10, soon)], ledger);
  assert.equal(result.verdict, 'MISMATCH');
  assert.equal(result.confidence, 'high');
});

test('added and removed files keep a snapshot entry, a label edit does not', () => {
  const before = copy();
  const ledger = { version: 1, releases: { 'acme/tool@v1.2.3': { captured_at: '2026-10-20T00:00:00Z', assets: structuredClone(before.assets) } } };
  const changed = edit => { const live = copy(); edit(live.assets); return changedSince(compareLedger([assess(tool, live, 10, soon)], ledger)[0]); };
  assert.equal(changed(() => {}), false);
  assert.equal(changed(assets => { assets[0].updated_at = '2026-10-21T00:00:00Z'; }), false);
  assert.equal(changed(assets => { assets[0].id = 18; }), true);
  assert.equal(changed(assets => { assets.push({ ...assets[0], id: 19, name: 'tool.sig' }); }), true);
  assert.equal(changed(assets => { assets[0].name = 'renamed.tar.gz'; }), true);
});
