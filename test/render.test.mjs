import assert from 'node:assert/strict';
import test from 'node:test';
import { detectStyle, table } from '../dist/render.js';

const result = (name, verdict, extra = {}) => ({ tool: { name, version: '1.0.0', source: { owner: 'o', repo: name }, evidence: { discoverer: 'manual', detail: 'test' } }, verdict, reasons: ['reason'], checked: [], unchecked: [], signals: [], ...extra });

test('colour follows the terminal and NO_COLOR', () => {
  assert.equal(detectStyle({ isTTY: false }, {}).color, false);
  assert.equal(detectStyle({ isTTY: true, columns: 80 }, {}).color, true);
  assert.equal(detectStyle({ isTTY: true, columns: 80 }, { NO_COLOR: '' }).color, false);
  assert.equal(detectStyle({ isTTY: false }, { FORCE_COLOR: '1' }).color, true);
  assert.equal(detectStyle({ isTTY: true, columns: 0 }, {}).width, undefined);
  assert.equal(detectStyle({ isTTY: true, columns: 80 }, {}).width, 80);
});

test('table shows a header, flagged releases first, groups and a next step', () => {
  const unmapped = { ...result('local', 'UNKNOWN'), tool: { name: 'local', version: '1', evidence: { discoverer: 'homebrew', detail: 'x' } } };
  const drifted = result('bad', 'DRIFTED', { confidence: 'high', signals: [{ kind: 'late-update', asset: 'a', detail: 'a: uploaded 2026-12-02T00:00:00Z, more than 10m after publication', confidence: 'high' }] });
  const out = table([result('fine', 'OK'), unmapped, drifted, result('open', 'UNPROTECTED')], { color: false, unicode: false }, false, { version: '9.9.9', snapshot: null });
  const lines = out.split('\n');
  assert.match(lines[1], /^releasedrift {2}9\.9\.9 {2}- {2}4 tools {2}- {2}0 releases {2}- {2}no snapshot yet$/);
  assert.match(lines[3], /^X DRIFTED bad 1\.0\.0 {2}- {2}o\/bad$/);
  assert.match(lines[4], /^ {10}1 asset uploaded late on 2026-12-02 · high confidence$/);
  assert.match(out, /^! mutable +1 {2}open$/m);
  assert.match(out, /^\+ immutable +1 {2}fine$/m);
  assert.match(out, /^\. not on GitHub +1 {2}local$/m);
  assert.match(out, /^X 1 release changed after publishing\. Often benign/m);
  assert.match(out, /^Next {2}releasedrift --explain bad/m);
  assert.doesNotMatch(out, /\u001b\[/);
  assert.match(table([drifted], { color: true, unicode: true }), /\u001b\[41m/);
});

test('all clear and empty states', () => {
  const clear = table([result('fine', 'OK', { release: { assets: [] } })], { color: false, unicode: true }, false, { snapshot: '2026-12-20T10:00:00Z' });
  assert.match(clear, /snapshot 2026-12-20/);
  assert.match(clear, /✔ All clear\. No release assets changed since your snapshot\./);
  const empty = table([], { color: false, unicode: true }, false, { version: '1.0.0', snapshot: null });
  assert.match(empty, /No tools found to check\./);
  assert.match(empty, /Homebrew, Go, Cargo, pipx and Scoop installs/);
  assert.match(empty, /mytool: owner\/repo@v1\.2\.3/);
  assert.doesNotMatch(empty, /snapshot/);
});

test('every line fits narrow terminals', () => {
  const rows = [result('a-rather-long-tool-name', 'UNPROTECTED'), result('bad', 'DRIFTED', { confidence: 'high', signals: [{ kind: 'late-update', asset: 'a', detail: 'a: uploaded 2026-12-02T00:00:00Z, more than 10m after publication', confidence: 'high' }] }), ...Array.from({ length: 30 }, (_, i) => result(`open${i}`, 'UNPROTECTED'))];
  for (const width of [50, 60, 80, 100]) for (const all of [false, true]) {
    const out = table(rows, { color: false, unicode: true, width }, all, { version: '0.1.6', snapshot: null });
    for (const line of out.split('\n')) assert.ok(line.length < width, `${width}: ${line}`);
  }
});

test('--all gives every tool a line with its reason', () => {
  const rows = [result('fine', 'OK'), result('open', 'UNPROTECTED'), result('gone', 'UNKNOWN', { reasons: ['No GitHub release found for tag v1'] })];
  const out = table(rows, { color: false, unicode: false, width: 80 }, true);
  assert.match(out, /^! open +1\.0\.0 +mutable release$/m);
  assert.match(out, /^\+ fine +1\.0\.0 +immutable release$/m);
  assert.match(out, /^\? gone +1\.0\.0 +no GitHub release found for tag v1$/m);
});

test('a change to files you did not install is a warning, not all clear', () => {
  const signal = { kind: 'snapshot-change', asset: 'tool.exe', detail: 'tool.exe: replaced', confidence: 'high', informational: true, scope: 'other-platform', change: { asset: 'tool.exe', type: 'replaced', fields: ['digest'] } };
  const changed = result('cli', 'CHANGED', { signals: [signal] });
  const out = table([changed, result('fine', 'OK')], { color: false, unicode: false }, false, { snapshot: '2026-12-20T10:00:00Z' });
  assert.match(out, /^! changed, not yours +1 {2}cli$/m);
  assert.match(out, /^! 1 release changed, but not the files you installed\.$/m);
  assert.match(out, /^Next {2}releasedrift --explain cli/m);
  assert.doesNotMatch(out, /All clear/);
  const all = table([changed], { color: false, unicode: false }, true);
  assert.match(all, /1 asset replaced since snapshot · other platforms only/);
});

test('the header says how much of the scan the snapshot covers', () => {
  const out = table([result('a', 'OK', { snapshot: 'covered' }), result('b', 'OK', { snapshot: 'missing' })], { color: false, unicode: false }, false, { snapshot: '2026-12-20T10:00:00Z' });
  assert.match(out.split('\n')[1], /snapshot 2026-12-20 \(covers 1 of 2\)$/);
  const full = table([result('a', 'OK', { snapshot: 'covered' })], { color: false, unicode: false }, false, { snapshot: '2026-12-20T10:00:00Z' });
  assert.match(full.split('\n')[1], /snapshot 2026-12-20$/);
});

test('a deleted release gets its own footer line, and --all is not suggested twice', () => {
  const deleted = result('gone', 'DRIFTED', { confidence: 'high', signals: [{ kind: 'release-deleted', detail: 'v1.0.0: release deleted since snapshot', confidence: 'high' }] });
  const out = table([deleted], { color: false, unicode: false, width: 100 }, false, { snapshot: '2026-12-20T10:00:00Z' });
  assert.match(out, /^X 1 release was deleted since your snapshot\.$/m);
  assert.doesNotMatch(out, /changed after publishing/);
  assert.doesNotMatch(out, /Often benign/);
  const broken = result('broken', 'UNKNOWN', { error: true, reasons: ['GitHub request failed'] });
  assert.match(table([broken], { color: false, unicode: false }, false), /Next {2}releasedrift --all/);
  assert.doesNotMatch(table([broken], { color: false, unicode: false }, true), /releasedrift --all/);
});
