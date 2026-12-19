import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assess, tagCandidates } from '../dist/audit.js';
import { discoverScoop } from '../dist/discoverers/scoop.js';
import { detail } from '../dist/render.js';

const hash = 'a'.repeat(64);
const url = 'https://github.com/example/cli/releases/download/v2.0/cli.zip';

async function fixture(t, manifest, info) {
  const root = await mkdtemp(join(tmpdir(), 'scoop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'apps', 'example-cli', 'current');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'manifest.json'), JSON.stringify({ version: '2.0', ...manifest }));
  if (info) await writeFile(join(folder, 'install.json'), JSON.stringify(info));
  return root;
}

test('Scoop uses the installed architecture and removes the local rename suffix', async t => {
  const root = await fixture(t, { architecture: {
    '32bit': { url: 'https://example.org/other.zip' },
    '64bit': { url: url + '#/renamed.zip', hash }
  } }, { architecture: '64bit' });
  const [tool] = await discoverScoop(root);
  assert.equal(tool.name, 'example-cli');
  assert.equal(tool.version, '2.0');
  assert.deepEqual(tool.source, { owner: 'example', repo: 'cli' });
  assert.equal(tool.evidence.releaseTag, 'v2.0');
  assert.equal(tool.evidence.assetUrl, url);
  assert.equal(tool.evidence.sha256, hash);
});

test('Scoop reads Windows UTF-8 BOMs and singleton downloads', async t => {
  const root = await fixture(t, {});
  const current = join(root, 'apps', 'example-cli', 'current');
  const manifest = { version: '2.0', architecture: { arm64: { url: [url], hash: [hash] } } };
  await writeFile(join(current, 'manifest.json'), '\uFEFF' + JSON.stringify(manifest));
  await writeFile(join(current, 'install.json'), '\uFEFF{"architecture":"arm64"}');
  const [tool] = await discoverScoop(root);
  assert.equal(tool.evidence.sha256, hash);
});

test('Scoop does not guess an architecture from broken install metadata', async t => {
  const root = await fixture(t, { url, hash, architecture: { '64bit': { url, hash } } });
  for (const info of ['{', 'null', '{"architecture":64}', '{"architecture":"32bit"}', '{"architecture":"constructor"}']) {
    await writeFile(join(root, 'apps', 'example-cli', 'current', 'install.json'), info);
    const [tool] = await discoverScoop(root);
    assert.equal(tool.version, '2.0');
    assert.equal(tool.source, undefined);
    assert.equal(tool.evidence.sha256, undefined);
  }
});

test('a different architecture URL cannot inherit the default download hash', async t => {
  const root = await fixture(t, {
    url: 'https://example.org/default.zip', hash, architecture: { '64bit': { url } }
  }, { architecture: '64bit' });
  const [tool] = await discoverScoop(root);
  assert.equal(tool.evidence.assetUrl, url);
  assert.equal(tool.evidence.sha256, undefined);
});

test('Scoop compares only the exact release asset and reports the correct package manager', async t => {
  const root = await fixture(t, { url, hash });
  const [tool] = await discoverScoop(root);
  assert.deepEqual(tagCandidates(tool), ['v2.0']);
  const asset = { name: 'cli.zip', browser_download_url: url, digest: 'sha256:' + 'b'.repeat(64) };
  const release = { tag_name: 'v2.0', immutable: false, assets: [asset] };
  const result = assess(tool, release);
  assert.equal(result.verdict, 'MISMATCH');
  assert.equal(result.signals[0].kind, 'scoop-mismatch');
  assert.match(result.reasons[0], /Scoop pinned/);
  assert.match(detail(result), /Scoop pin differs .*cli\.zip/);
  asset.browser_download_url = url + '.sig';
  assert.equal(assess(tool, release).verdict, 'UNPROTECTED');
});

test('Scoop never compares a source archive hash to a release asset', async t => {
  const root = await fixture(t, { url: 'https://github.com/example/cli/archive/refs/tags/v2.0.zip', hash });
  const [tool] = await discoverScoop(root);
  assert.equal(tool.evidence.releaseTag, 'v2.0');
  assert.equal(tool.evidence.assetUrl, undefined);
  assert.equal(tool.evidence.sha256, undefined);
});

test('ambiguous or unpinned Scoop downloads stay unknown', async t => {
  for (const manifest of [
    { url: 'https://example.org/cli.zip', hash },
    { url: 'https://github.com/example/cli/releases/latest/download/cli.zip', hash },
    { url: url + '/extra', hash },
    { url: 'https://github.com/example/cli/releases/download/v2.0/', hash },
    { url: [url, 'https://example.org/plugin.zip'], hash: [hash, hash] },
    { url: [null], hash },
    { architecture: { '64bit': { url, hash } } }
  ]) {
    const [tool] = await discoverScoop(await fixture(t, manifest));
    assert.equal(tool.source, undefined);
    assert.equal(tool.evidence.sha256, undefined);
  }
});

test('a broken manifest does not hide other Scoop packages', async t => {
  const root = await fixture(t, { url: [url], hash: ['sha512:' + hash] });
  const broken = join(root, 'apps', 'broken', 'current');
  await mkdir(broken, { recursive: true });
  await writeFile(join(broken, 'manifest.json'), '{');
  await mkdir(join(root, 'apps', 'incomplete', 'current', 'manifest.json'), { recursive: true });
  await writeFile(join(root, 'apps', 'unrelated.txt'), '');
  const tools = await discoverScoop(root);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].evidence.assetUrl, url);
  assert.equal(tools[0].evidence.sha256, undefined);
});
