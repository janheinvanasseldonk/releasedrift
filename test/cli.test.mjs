import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const mock = new URL('./fixtures/mock-fetch.mjs', import.meta.url).href;

test('CLI snapshots and detects a later digest change without network', async () => {
  const home = await mkdtemp(join(tmpdir(), 'releasedrift-cli-'));
  const map = join(home, 'map.yml');
  await writeFile(map, 'tool: acme/tool@v1.2.3\n');
  const cli = resolve('dist/cli.js');
  const env = { ...process.env, RELEASEDRIFT_HOME: join(home, '.releasedrift'), CARGO_HOME: join(home, 'cargo'), GOBIN: join(home, 'go', 'bin'), SCOOP: join(home, 'scoop'), PATH: join(home, 'empty'), GITHUB_TOKEN: '' };
  const run = (command, digest) => spawnSync(process.execPath, ['--import', mock, cli, command, '--map', map, '--json'], { env: { ...env, MOCK_DIGEST: digest }, encoding: 'utf8' });
  const snapshot = run('snapshot', 'a'.repeat(64));
  assert.equal(snapshot.status, 0, snapshot.stderr);
  const ledger = JSON.parse(await readFile(join(home, '.releasedrift', 'ledger.json'), 'utf8'));
  assert.equal(ledger.releases['acme/tool@v1.2.3'].assets[0].digest, `sha256:${'a'.repeat(64)}`);
  const check = run('check', 'b'.repeat(64));
  assert.equal(check.status, 1, check.stderr);
  const result = JSON.parse(check.stdout);
  assert.equal(result[0].verdict, 'DRIFTED');
  assert.match(result[0].reasons[0], /: replaced after the snapshot \(snapshot \d{4}-\d\d-\d\d\); GitHub's timestamps did not change; digest sha256:aaaaaaaaaaaa… → sha256:bbbbbbbbbbbb…$/);
  const change = result[0].signals[0].change;
  assert.equal(change.type, 'replaced');
  assert.deepEqual(change.fields, ['digest']);
  assert.equal(change.before.digest, `sha256:${'a'.repeat(64)}`);
  assert.equal(change.after.digest, `sha256:${'b'.repeat(64)}`);
  assert.ok(change.snapshot_at && change.after.updated_at);
  const human = spawnSync(process.execPath, ['--import', mock, cli, 'check', '--map', map], { env: { ...env, MOCK_DIGEST: 'b'.repeat(64) }, encoding: 'utf8' });
  assert.match(human.stdout, /1 asset replaced since snapshot · high confidence/);
  assert.equal(result[0].confidence, 'high');
  assert.equal(result[0].signals[0].confidence, 'high');
  const explained = spawnSync(process.execPath, ['--import', mock, cli, '--explain', 'tool', '--map', map], { env: { ...env, MOCK_DIGEST: 'b'.repeat(64) }, encoding: 'utf8' });
  assert.equal(explained.status, 1, explained.stderr);
  assert.match(explained.stdout, /DRIFTED {2}high confidence/);
  assert.match(explained.stdout, /^Signals$/m);
  assert.match(explained.stdout, /\[high\]$/m);
  assert.equal(run('check', 'a'.repeat(64)).status, 0);
  const rate = spawnSync(process.execPath, ['--import', mock, cli, 'check', '--map', map, '--json'], { env: { ...env, MOCK_RATE_LIMIT: '1' }, encoding: 'utf8' });
  assert.equal(rate.status, 2, rate.stderr);
  assert.match(JSON.parse(rate.stdout)[0].reasons[0], /rate limit reached/);
  const watch = run('watch', 'b'.repeat(64));
  assert.equal(watch.status, 1, watch.stderr);
  assert.match(watch.stderr, /Release drift detected/);
});

test('CLI prints its package version', async () => {
  const pkg = JSON.parse(await readFile(resolve('package.json'), 'utf8'));
  const result = spawnSync(process.execPath, [resolve('dist/cli.js'), '--version'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), pkg.version);
});

test('CI style: --map-only with a committed ledger file', async () => {
  const home = await mkdtemp(join(tmpdir(), 'releasedrift-ci-'));
  const map = join(home, 'map.yml');
  const ledger = join(home, 'repo', 'releasedrift.ledger.json');
  await writeFile(map, 'tool: acme/tool@v1.2.3\n');
  const cli = resolve('dist/cli.js');
  const scoop = join(home, 'scoop');
  const current = join(scoop, 'apps', 'scoop-tool', 'current');
  await mkdir(current, { recursive: true });
  await writeFile(join(current, 'manifest.json'), JSON.stringify({
    version: '1.2.3', url: 'https://github.com/acme/tool/releases/download/v1.2.3/tool.tar.gz', hash: 'b'.repeat(64)
  }));
  // --map-only must ignore Scoop even when the installed pin differs.
  const env = { ...process.env, RELEASEDRIFT_HOME: join(home, 'state'), SCOOP: scoop, GITHUB_TOKEN: 'fixture', CI: 'true' };
  const run = (args, digest) => spawnSync(process.execPath, ['--import', mock, cli, ...args, '--map-only', '--map', map, '--ledger', ledger], { env: { ...env, MOCK_DIGEST: digest }, encoding: 'utf8' });
  // A --ledger that does not exist must not pass as a clean run.
  const first = run(['check'], 'a'.repeat(64));
  assert.equal(first.status, 2, first.stderr);
  assert.match(first.stderr, /snapshot file .*releasedrift\.ledger\.json not found/);
  const snapshot = run(['snapshot'], 'a'.repeat(64));
  assert.equal(snapshot.status, 0);
  assert.doesNotMatch(snapshot.stdout, /homebrew/i);
  assert.doesNotMatch(snapshot.stdout, /scoop-tool/);
  assert.ok(JSON.parse(await readFile(ledger, 'utf8')).releases['acme/tool@v1.2.3']);
  const same = run(['check'], 'a'.repeat(64));
  assert.equal(same.status, 0, same.stderr);
  assert.doesNotMatch(same.stderr, /No snapshot yet/);
  const changed = run(['check', '--json'], 'b'.repeat(64));
  assert.equal(changed.status, 1);
  assert.equal(JSON.parse(changed.stdout)[0].verdict, 'DRIFTED');
  const missing = spawnSync(process.execPath, [cli, 'check', '--map-only'], { cwd: home, env, encoding: 'utf8' });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--map-only needs a map/);

  const local = spawnSync(process.execPath, ['--import', mock, cli, 'check', '--json'], {
    cwd: home, encoding: 'utf8',
    env: { ...env, CARGO_HOME: join(home, 'cargo'), GOBIN: join(home, 'go', 'bin'), PATH: join(home, 'empty') }
  });
  assert.equal(local.status, 1, local.stderr);
  const [result] = JSON.parse(local.stdout);
  assert.equal(result.tool.name, 'scoop-tool');
  assert.equal(result.verdict, 'MISMATCH');
});

test('snapshot --only accepts one tool and leaves the rest of the baseline alone', async () => {
  const home = await mkdtemp(join(tmpdir(), 'releasedrift-only-'));
  const map = join(home, 'map.yml');
  await writeFile(map, 'tool: acme/tool@v1.2.3\nother: acme/tool@v1.2.3-other\n');
  const cli = resolve('dist/cli.js');
  const env = { ...process.env, RELEASEDRIFT_HOME: join(home, 'state'), GITHUB_TOKEN: '', CI: 'true' };
  const run = (args, digest) => spawnSync(process.execPath, ['--import', mock, cli, ...args, '--map-only', '--map', map, '--json'], { env: { ...env, MOCK_DIGEST: digest }, encoding: 'utf8' });
  assert.equal(run(['snapshot'], 'a'.repeat(64)).status, 0);
  const path = join(home, 'state', 'ledger.json');
  const before = JSON.parse(await readFile(path, 'utf8'));
  const accepted = run(['snapshot', '--only', 'tool'], 'b'.repeat(64));
  assert.equal(accepted.status, 0, accepted.stderr);
  const after = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(after.releases['acme/tool@v1.2.3'].assets[0].digest, `sha256:${'b'.repeat(64)}`);
  assert.deepEqual(after.releases['acme/tool@v1.2.3-other'], before.releases['acme/tool@v1.2.3-other']);
  const missing = run(['snapshot', '--only', 'nope'], 'b'.repeat(64));
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--only: nope not found/);
  const wrong = spawnSync(process.execPath, [cli, 'check', '--only', 'tool'], { env, encoding: 'utf8' });
  assert.match(wrong.stderr, /--only is available with snapshot only/);
});

test('a typo in the map or an empty ledger fails instead of passing', async () => {
  const home = await mkdtemp(join(tmpdir(), 'releasedrift-typo-'));
  const map = join(home, 'map.yml');
  const ledger = join(home, 'ledger.json');
  await writeFile(map, 'tool: acme/tool@v1.2.3\n');
  const cli = resolve('dist/cli.js');
  const env = { ...process.env, RELEASEDRIFT_HOME: join(home, 'state'), GITHUB_TOKEN: 'fixture', CI: 'true' };
  const run = (args, extra = {}) => spawnSync(process.execPath, ['--import', mock, cli, ...args, '--map-only', '--map', map, '--ledger', ledger], { env: { ...env, ...extra }, encoding: 'utf8' });
  // No ledger file yet: a snapshot that cannot find the release must not create one.
  const first = run(['snapshot'], { MOCK_MISSING: '1' });
  assert.equal(first.status, 2);
  assert.match(first.stderr, /snapshot not saved:\n {2}tool: No GitHub release found for acme\/tool@v1\.2\.3; check the repository and tag in .*map\.yml:1/);
  await assert.rejects(readFile(ledger), { code: 'ENOENT' });
  // The release appears: the earlier 404 is not reused from the cache.
  assert.equal(run(['snapshot']).status, 0);
  const saved = await readFile(ledger, 'utf8');
  // An existing ledger is left alone.
  await writeFile(map, 'tool: acme/tool@v1.2.33\n');
  assert.equal(run(['snapshot'], { MOCK_MISSING: '1' }).status, 2);
  assert.equal(run(['snapshot', '--only', 'tool'], { MOCK_RATE_LIMIT: '1' }).status, 2);
  assert.equal(await readFile(ledger, 'utf8'), saved);
  const check = run(['check'], { MOCK_MISSING: '1' });
  assert.equal(check.status, 2);
  assert.doesNotMatch(check.stdout, /All clear/);
  await writeFile(ledger, JSON.stringify({ version: 1, releases: {} }));
  const empty = run(['check']);
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /ledger\.json has no releases in it/);
});

test('a discovered tool without a release does not fail the check or block a snapshot', async () => {
  const home = await mkdtemp(join(tmpdir(), 'releasedrift-norelease-'));
  const scoop = join(home, 'scoop');
  const current = join(scoop, 'apps', 'scoop-tool', 'current');
  await mkdir(current, { recursive: true });
  await writeFile(join(current, 'manifest.json'), JSON.stringify({
    version: '1.2.3', url: 'https://github.com/acme/tool/releases/download/v1.2.3/tool.tar.gz', hash: 'a'.repeat(64)
  }));
  const env = { ...process.env, RELEASEDRIFT_HOME: join(home, 'state'), SCOOP: scoop, CARGO_HOME: join(home, 'cargo'), GOBIN: join(home, 'go', 'bin'), PATH: join(home, 'empty'), GITHUB_TOKEN: '', CI: 'true', MOCK_MISSING: '1' };
  const run = args => spawnSync(process.execPath, ['--import', mock, resolve('dist/cli.js'), ...args], { cwd: home, env, encoding: 'utf8' });
  assert.equal(run(['check']).status, 0);
  assert.equal(run(['snapshot']).status, 0);
  // Naming it is asking for that release.
  const only = run(['snapshot', '--only', 'scoop-tool']);
  assert.equal(only.status, 2);
  assert.match(only.stderr, /scoop-tool: No GitHub release found for tag v1\.2\.3/);
});

test('a release deleted after the snapshot fails the check, every time', async () => {
  const home = await mkdtemp(join(tmpdir(), 'releasedrift-deleted-'));
  const map = join(home, 'map.yml');
  await writeFile(map, 'tool: acme/tool@v1.2.3\n');
  const cli = resolve('dist/cli.js');
  const env = { ...process.env, RELEASEDRIFT_HOME: join(home, '.releasedrift'), CARGO_HOME: join(home, 'cargo'), GOBIN: join(home, 'go', 'bin'), SCOOP: join(home, 'scoop'), PATH: join(home, 'empty'), GITHUB_TOKEN: '' };
  const run = (args, extra = {}) => spawnSync(process.execPath, ['--import', mock, cli, ...args, '--map', map], { env: { ...env, ...extra }, encoding: 'utf8' });
  assert.equal(run(['snapshot', '--json']).status, 0);
  const json = run(['check', '--json'], { MOCK_MISSING: '1' });
  assert.equal(json.status, 1, json.stderr);
  const [result] = JSON.parse(json.stdout);
  assert.equal(result.verdict, 'DRIFTED');
  assert.equal(result.signals[0].kind, 'release-deleted');
  assert.match(result.reasons[0], /^v1\.2\.3: release deleted since snapshot/);
  // The 404 is cached for other lookups, but never for a snapshotted release.
  const human = run(['check'], { MOCK_MISSING: '1' });
  assert.equal(human.status, 1, human.stderr);
  assert.match(human.stdout, /release deleted since snapshot/);
  assert.doesNotMatch(human.stdout, /All clear/);
  // A map entry that was never in the snapshot is a mistake in the map, not drift.
  const other = join(home, 'other.yml');
  await writeFile(other, 'tool: acme/tool@v9.9.9\n');
  const unknown = spawnSync(process.execPath, ['--import', mock, cli, 'check', '--json', '--map', other], { env: { ...env, MOCK_MISSING: '1' }, encoding: 'utf8' });
  assert.equal(unknown.status, 2, unknown.stderr);
  assert.equal(JSON.parse(unknown.stdout)[0].verdict, 'UNKNOWN');
});

test('a new version that is not in the snapshot is not called all clear', async () => {
  const home = await mkdtemp(join(tmpdir(), 'releasedrift-upgrade-'));
  const map = join(home, 'map.yml');
  const cli = resolve('dist/cli.js');
  const env = { ...process.env, RELEASEDRIFT_HOME: join(home, '.releasedrift'), CARGO_HOME: join(home, 'cargo'), GOBIN: join(home, 'go', 'bin'), SCOOP: join(home, 'scoop'), PATH: join(home, 'empty'), GITHUB_TOKEN: '' };
  const run = args => spawnSync(process.execPath, ['--import', mock, cli, ...args, '--map', map], { env, encoding: 'utf8' });
  await writeFile(map, 'tool: acme/tool@v1.2.3\n');
  assert.equal(run(['snapshot']).status, 0);
  await writeFile(map, 'tool: acme/tool@v1.2.4\n');
  const check = run(['check']);
  assert.equal(check.status, 0, check.stderr);
  assert.doesNotMatch(check.stdout, /All clear/);
  assert.match(check.stdout, /1 release is not in it yet: tool/);
  assert.match(check.stdout, /Next {2}releasedrift snapshot/);
  assert.equal(JSON.parse(run(['check', '--json']).stdout)[0].snapshot, 'missing');
});

test('help is suggested, and a zero grace window is accepted', () => {
  const cli = resolve('dist/cli.js');
  const help = spawnSync(process.execPath, [cli, 'help'], { encoding: 'utf8' });
  assert.equal(help.status, 2);
  assert.match(help.stderr, /Unknown argument help; use --help/);
  const zero = spawnSync(process.execPath, [cli, '--grace', '0s', '--help'], { encoding: 'utf8' });
  assert.equal(zero.status, 0, zero.stderr);
  assert.match(zero.stdout, /--grace DURATION/);
  const interval = spawnSync(process.execPath, [cli, '--interval', '0s', '--help'], { encoding: 'utf8' });
  assert.equal(interval.status, 2);
  assert.match(interval.stderr, /Invalid duration 0s/);
});

test('warns once per tool when a local releasedrift.yml overrides a discovered tool without breaking --json', async () => {
  const home = await mkdtemp(join(tmpdir(), 'releasedrift-override-'));
  const scoop = join(home, 'scoop');
  const current = join(scoop, 'apps', 'scoop-tool', 'current');
  await mkdir(current, { recursive: true });
  await writeFile(join(current, 'manifest.json'), JSON.stringify({
    version: '1.2.3', url: 'https://github.com/acme/tool/releases/download/v1.2.3/tool.tar.gz', hash: 'a'.repeat(64)
  }));
  // Cargo finds a tool with the same name, so the note could print twice.
  const cargoHome = join(home, 'cargo');
  await mkdir(cargoHome, { recursive: true });
  await writeFile(join(cargoHome, '.crates2.json'), JSON.stringify({ installs: { 'scoop-tool 1.0.0 (registry+https://github.com/rust-lang/crates.io-index)': { bins: ['scoop-tool'] } } }));
  await writeFile(join(home, 'releasedrift.yml'), 'scoop-tool: acme/tool@v1.2.3\n');
  const env = { ...process.env, RELEASEDRIFT_HOME: join(home, 'state'), SCOOP: scoop, CARGO_HOME: cargoHome, GOBIN: join(home, 'go', 'bin'), PATH: join(home, 'empty'), GITHUB_TOKEN: '', CI: 'true' };
  const result = spawnSync(process.execPath, ['--import', mock, resolve('dist/cli.js'), 'check', '--json'], { cwd: home, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const matches = result.stderr.match(/releasedrift\.yml overrides .+?'s scoop-tool/gi) ?? [];
  assert.equal(matches.length, 1, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].tool.name, 'scoop-tool');
});

test('rate-limited snapshots skip empty writes and report partial coverage', async () => {
  const home = await mkdtemp(join(tmpdir(), 'releasedrift-limited-'));
  const scoop = join(home, 'scoop');
  const state = join(home, 'state');
  const ledger = join(state, 'ledger.json');
  const env = { ...process.env, RELEASEDRIFT_HOME: state, SCOOP: scoop, CARGO_HOME: join(home, 'cargo'), GOBIN: join(home, 'go', 'bin'), PATH: join(home, 'empty'), GITHUB_TOKEN: 'fixture', CI: 'true' };
  const run = (command, extra = {}) => spawnSync(process.execPath, ['--import', mock, resolve('dist/cli.js'), command], { cwd: home, env: { ...env, ...extra }, encoding: 'utf8' });
  for (const version of ['1.2.3', '2.0.0']) {
    const current = join(scoop, 'apps', 'tool-' + version, 'current');
    await mkdir(current, { recursive: true });
    await writeFile(join(current, 'manifest.json'), JSON.stringify({
      version, url: 'https://github.com/acme/tool/releases/download/v' + version + '/tool.tar.gz', hash: 'a'.repeat(64)
    }));
  }

  const blocked = run('snapshot', { MOCK_RATE_LIMIT: '1' });
  assert.equal(blocked.status, 2, blocked.stderr);
  await assert.rejects(readFile(ledger), { code: 'ENOENT' });
  assert.doesNotMatch(blocked.stdout, /Saved 0/);

  await mkdir(state, { recursive: true });
  await writeFile(ledger, JSON.stringify({ version: 1, releases: {} }));
  assert.match(run('check', { MOCK_LIMIT_TAG: 'v2.0.0' }).stderr, /No snapshot yet/);

  const partial = run('snapshot', { MOCK_LIMIT_TAG: 'v2.0.0' });
  assert.equal(partial.status, 2, partial.stderr);
  assert.match(partial.stderr, /Saved 1 of 2.*snapshot.*2030-01-01T00:00:00/);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(ledger, 'utf8')).releases), ['acme/tool@v1.2.3']);
});

test('snapshot keeps the old entry of a changed release until --only accepts it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'releasedrift-keep-'));
  const map = join(home, 'map.yml');
  const path = join(home, 'state', 'ledger.json');
  const cli = resolve('dist/cli.js');
  const env = { ...process.env, RELEASEDRIFT_HOME: join(home, 'state'), GITHUB_TOKEN: 'fixture', CI: 'true' };
  const run = (args, digest) => spawnSync(process.execPath, ['--import', mock, cli, ...args, '--map-only', '--map', map], { env: { ...env, MOCK_DIGEST: digest.repeat(64) }, encoding: 'utf8' });
  const releases = async () => JSON.parse(await readFile(path, 'utf8')).releases;
  await writeFile(map, 'tool: acme/tool@v1.2.3\n');
  assert.equal(run(['snapshot'], 'a').status, 0);
  const old = (await releases())['acme/tool@v1.2.3'];

  // Nothing but the changed release: the file stays as it was.
  const alone = run(['snapshot'], 'b');
  assert.equal(alone.status, 1, alone.stderr);
  assert.match(alone.stdout, /1 asset replaced since snapshot/);
  assert.match(alone.stderr, /Kept the old snapshot of 1 tool whose release files changed: tool\n.*snapshot --only TOOL/);
  assert.doesNotMatch(alone.stdout + alone.stderr, /Saved|No releases to save/);
  assert.deepEqual((await releases())['acme/tool@v1.2.3'], old);

  // A new version is added next to it, and check still reports the change.
  await writeFile(map, 'tool: acme/tool@v1.2.3\nnewer: acme/tool@v2.0.0\n');
  const mixed = run(['snapshot', '--json'], 'b');
  assert.equal(mixed.status, 1, mixed.stderr);
  assert.deepEqual(JSON.parse(mixed.stdout).map(result => [result.tool.name, result.verdict]), [['newer', 'UNPROTECTED'], ['tool', 'DRIFTED']]);
  assert.deepEqual((await releases())['acme/tool@v1.2.3'], old);
  assert.equal((await releases())['acme/tool@v2.0.0'].assets[0].digest, `sha256:${'b'.repeat(64)}`);
  assert.equal(run(['check'], 'b').status, 1);

  const accepted = run(['snapshot', '--only', 'tool'], 'b');
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.doesNotMatch(accepted.stderr, /Kept/);
  assert.equal(run(['check'], 'b').status, 0);
  // With nothing changed, a plain snapshot works as before.
  assert.equal(run(['snapshot'], 'b').status, 0);
});

test('a rejected token is named in the normal output', async () => {
  const home = await mkdtemp(join(tmpdir(), 'releasedrift-token-'));
  const map = join(home, 'map.yml');
  await writeFile(map, 'tool: acme/tool@v1.2.3\nother: acme/tool@v2.0.0\n');
  const env = { ...process.env, RELEASEDRIFT_HOME: join(home, 'state'), GITHUB_TOKEN: 'fixture', CI: 'true', MOCK_STATUS: '401' };
  const check = spawnSync(process.execPath, ['--import', mock, resolve('dist/cli.js'), 'check', '--map-only', '--map', map], { env, encoding: 'utf8' });
  assert.equal(check.status, 2, check.stderr);
  const text = check.stdout.replace(/\s+/g, ' ');
  assert.equal(text.match(/GitHub rejected the token/g).length, 1);
  assert.match(text, /2 tools: GitHub rejected the token \(expired or wrong\)\. Check GITHUB_TOKEN, or sign in again with gh auth login\./);
  assert.doesNotMatch(text, /401/);
});
