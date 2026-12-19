import assert from 'node:assert/strict';
import test from 'node:test';
import { audit } from '../dist/audit.js';
import { parsePipx } from '../dist/discoverers/pipx.js';

function venv(name, spec) {
  return { metadata: { main_package: { package: name, package_version: '1.2.3', package_or_url: spec } } };
}

test('pipx uses explicit GitHub tags and keeps the installed package name', () => {
  const [git, wheel] = parsePipx({ venvs: {
    'tool-dev': venv('tool', 'git+https://github.com/acme/tool.git@v1.2.3'),
    helper: venv('helper', 'helper @ https://github.com/acme/utils/releases/download/1.2.3/helper.whl')
  } });
  assert.equal(git.name, 'tool');
  assert.equal(git.version, '1.2.3');
  assert.deepEqual(git.source, { owner: 'acme', repo: 'tool' });
  assert.equal(git.evidence.releaseTag, 'v1.2.3');
  assert.deepEqual(wheel.source, { owner: 'acme', repo: 'utils' });
  assert.equal(wheel.evidence.releaseTag, '1.2.3');
});

test('pipx leaves PyPI and ambiguous origins unknown without release requests', async () => {
  const tools = parsePipx({ venvs: {
    plain: venv('plain', 'plain==1.2.3'),
    branch: venv('branch', 'git+https://github.com/acme/branch.git@main'),
    stale: venv('stale', 'https://github.com/acme/stale/archive/refs/tags/v1.2.2.zip'),
    other: venv('other', 'https://example.org/acme/other/archive/refs/tags/v1.2.3.zip')
  } });
  assert.deepEqual(tools.map(tool => tool.name), ['plain', 'branch', 'stale', 'other']);
  for (const tool of tools) assert.equal(tool.source, undefined);
  let requests = 0;
  const results = await audit(tools, { release: async () => { requests++; } });
  assert.equal(requests, 0);
  for (const result of results) assert.equal(result.verdict, 'UNKNOWN');
});
