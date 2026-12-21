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
  assert.match(result[0].reasons[0], /digest changed/);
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
  const first = run(['check'], 'a'.repeat(64));
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stderr, /No snapshot yet\. Save one with releasedrift snapshot/);
  assert.doesNotMatch(first.stdout, /homebrew/i);
  assert.doesNotMatch(first.stdout, /scoop-tool/);
  assert.equal(run(['snapshot'], 'a'.repeat(64)).status, 0);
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
