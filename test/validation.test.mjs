import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitHubClient } from '../dist/github.js';
import { readLedger } from '../dist/ledger.js';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'releasedrift-validation-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('GitHubClient ignores corrupt cache.json and rebuilds it', async () => {
  await withTempDir(async (dir) => {
    const cachePath = join(dir, 'cache.json');
    await writeFile(cachePath, '{not valid json', 'utf8');

    const fakeFetch = async () => new Response(
      JSON.stringify({ tag_name: 'v1.0.0', html_url: 'https://github.com/o/r/releases/tag/v1.0.0', published_at: null, assets: [] }),
      { status: 200, headers: { 'content-type': 'application/json', etag: '"e1"' } },
    );
    const client = new GitHubClient(fakeFetch, '', cachePath);
    const release = await client.release({ owner: 'o', repo: 'r' }, 'v1.0.0');
    assert.equal(release?.tag_name, 'v1.0.0');
    await client.saveCache();

    const rebuilt = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.equal(rebuilt.version, 1);
    assert.equal(typeof rebuilt.entries, 'object');
    assert.equal(Array.isArray(rebuilt.entries), false);
  });
});

test('GitHubClient ignores cache.json when entries is an array', async () => {
  await withTempDir(async (dir) => {
    const cachePath = join(dir, 'cache.json');
    await writeFile(cachePath, JSON.stringify({ version: 1, entries: [] }), 'utf8');

    const fakeFetch = async () => new Response(
      JSON.stringify({ tag_name: 'v2.0.0', html_url: 'https://github.com/o/r/releases/tag/v2.0.0', published_at: null, assets: [] }),
      { status: 200, headers: { 'content-type': 'application/json', etag: '"e2"' } },
    );
    const client = new GitHubClient(fakeFetch, '', cachePath);
    const release = await client.release({ owner: 'o', repo: 'r' }, 'v2.0.0');
    assert.equal(release?.tag_name, 'v2.0.0');
  });
});

test('readLedger rejects releases array and names the file', async () => {
  await withTempDir(async (dir) => {
    const ledgerPath = join(dir, 'ledger.json');
    await writeFile(ledgerPath, JSON.stringify({ version: 1, releases: [] }), 'utf8');

    await assert.rejects(
      () => readLedger(ledgerPath),
      (err) => err.message.includes(ledgerPath) && err.message.includes('releases must be an object'),
    );
  });
});

test('readLedger rejects null assets and names the file and release entry', async () => {
  await withTempDir(async (dir) => {
    const ledgerPath = join(dir, 'ledger.json');
    await writeFile(
      ledgerPath,
      JSON.stringify({ version: 1, releases: { 'owner/repo@v1.0.0': { captured_at: '2026-01-01T00:00:00Z', assets: null } } }),
      'utf8',
    );

    await assert.rejects(
      () => readLedger(ledgerPath),
      (err) =>
        err.message.includes(ledgerPath) &&
        err.message.includes('owner/repo@v1.0.0') &&
        err.message.includes('assets must be an array'),
    );
  });
});

test('readLedger rejects invalid asset entry and names the file and release entry', async () => {
  await withTempDir(async (dir) => {
    const ledgerPath = join(dir, 'ledger.json');
    await writeFile(
      ledgerPath,
      JSON.stringify({ version: 1, releases: { 'owner/repo@v1.0.0': { captured_at: '2026-01-01T00:00:00Z', assets: [null] } } }),
      'utf8',
    );

    await assert.rejects(
      () => readLedger(ledgerPath),
      (err) =>
        err.message.includes(ledgerPath) &&
        err.message.includes('owner/repo@v1.0.0') &&
        err.message.includes('invalid asset entry'),
    );
  });
});
