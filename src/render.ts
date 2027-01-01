import type { Result, Signal, Verdict } from './types.js';

export interface Style { color: boolean; unicode: boolean; width?: number }

/** Colour only for a terminal, never when NO_COLOR is set; FORCE_COLOR overrides. */
export function detectStyle(stream: NodeJS.WriteStream, env: NodeJS.ProcessEnv = process.env): Style {
  const forced = env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '0';
  const color = forced || (!!stream.isTTY && env.NO_COLOR === undefined && env.TERM !== 'dumb');
  return { color, unicode: env.TERM !== 'dumb' && process.platform !== 'win32' || !!env.WT_SESSION, width: stream.isTTY ? stream.columns || undefined : undefined };
}

const codes = { bold: [1, 22], dim: [2, 22], red: [31, 39], green: [32, 39], yellow: [33, 39], cyan: [36, 39] } as const;
type Paint = (text: string, ...names: (keyof typeof codes)[]) => string;
const painter = (style: Style): Paint => (text, ...names) =>
  style.color && text ? names.reduce((value, name) => `\u001b[${codes[name][0]}m${value}\u001b[${codes[name][1]}m`, text) : text;

const order: Verdict[] = ['MISMATCH', 'DRIFTED', 'CHANGED', 'UNPROTECTED', 'OK', 'UNKNOWN'];
const tone: Record<Verdict, (keyof typeof codes)[]> = { MISMATCH: ['red', 'bold'], DRIFTED: ['red', 'bold'], CHANGED: ['yellow', 'bold'], UNPROTECTED: ['yellow'], OK: ['green'], UNKNOWN: ['dim'] };
const icons: Record<Verdict, [string, string]> = { MISMATCH: ['✖', 'X'], DRIFTED: ['✖', 'X'], CHANGED: ['▲', '!'], UNPROTECTED: ['▲', '!'], OK: ['✔', '+'], UNKNOWN: ['?', '?'] };

function fit(text: string, width: number): string {
  return text.length > width ? text.slice(0, Math.max(0, width - 1)) + '…' : text;
}

function wrap(text: string, width: number): string[] {
  if (!Number.isFinite(width) || text.length <= width) return [text];
  const out: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && line.length + 1 + word.length > width) { out.push(line); line = word; }
    else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out.map(part => fit(part, width));
}

function day(value: string): string { return value.slice(0, 10); }

function plural(count: number, word: string): string { return `${count} ${word}${count === 1 ? '' : 's'}`; }

const unmapped = (result: Result) => !result.tool.source && result.verdict === 'UNKNOWN' && !result.error;

/** One short line per result; full details stay in --explain and --json. */
export function detail(result: Result): string {
  const counted = result.signals.filter(signal => !signal.informational);
  // Uploader notes are routine (CI bots), so only old late uploads are hinted at here.
  const old = result.signals.filter(signal => signal.informational && !signal.scope && signal.kind === 'late-update').length;
  const suffix = old ? ` · ${plural(old, 'old late upload')}` : '';
  const byKind = (kind: Signal['kind']) => counted.filter(signal => signal.kind === kind);
  if (result.verdict === 'MISMATCH') {
    const scoop = result.tool.evidence.discoverer === 'scoop';
    const assets = byKind(scoop ? 'scoop-mismatch' : 'homebrew-mismatch').map(signal => signal.asset).filter(Boolean);
    return `${scoop ? 'Scoop' : 'Homebrew'} pin differs from GitHub digest for ${assets.join(', ') || 'an asset'}`;
  }
  if (result.verdict === 'CHANGED') {
    // A late upload the snapshot comparison settled is already covered by its own line, or unchanged.
    const settled = (signal: Signal) => signal.kind === 'late-update' && signal.scope !== 'built-from-source' && signal.scope !== 'other-platform';
    const demoted = result.signals.filter(signal => signal.scope && !settled(signal));
    const source = demoted.some(signal => signal.scope === 'built-from-source');
    const platform = demoted.some(signal => signal.scope === 'other-platform');
    return `${summary(demoted).join('; ') || 'release changed'} · ${source ? 'built from source, not from these files' : platform ? 'other platforms only' : 'existing files unchanged'}`;
  }
  if (result.verdict === 'DRIFTED') {
    const parts = summary(counted);
    return `${parts.join('; ') || result.reasons[0] || 'drift detected'}${result.confidence ? ` · ${result.confidence} confidence` : ''}`;
  }
  if (result.verdict === 'UNPROTECTED') return `mutable release${suffix}`;
  if (result.verdict === 'OK') return `immutable release${suffix}`;
  if (unmapped(result)) return 'not mapped to a GitHub repository';
  const reason = result.reasons[0] ?? 'not checked';
  return /^GitHub/.test(reason) ? reason : reason.charAt(0).toLowerCase() + reason.slice(1);
}

/** Short phrases for snapshot changes, deletions and late uploads. */
function summary(signals: Signal[]): string[] {
    const byKind = (kind: Signal['kind']) => signals.filter(signal => signal.kind === kind);
    const parts: string[] = [];
    const deleted = byKind('release-deleted');
    if (deleted.length) parts.push(`release deleted since snapshot`);
    const snapshot = byKind('snapshot-change');
    if (snapshot.length) {
      const kinds = new Map<string, number>();
      for (const signal of snapshot) { const type = signal.change?.type ?? 'changed'; kinds.set(type, (kinds.get(type) ?? 0) + 1); }
      const latest = snapshot.filter(signal => signal.change && (signal.change.type === 'added' || signal.change.fields.some(field => field.endsWith('_at')))).map(signal => signal.change?.after?.updated_at ?? signal.change?.after?.created_at).filter((value): value is string => !!value).sort().pop();
      const what = [...kinds].map(([type, count]) => `${plural(count, 'asset')} ${type === 'modified' ? 'changed' : type}`).join(', ');
      parts.push(`${what} since snapshot${latest ? `, last on ${day(latest)}` : ''}`);
    }
    const late = byKind('late-update');
    if (late.length) {
      const dates = late.map(signal => /(?:uploaded|updated) (\S+),/.exec(signal.detail)?.[1]).filter((value): value is string => !!value).sort();
      const when = dates.length ? ` on ${day(dates[0])}${day(dates[dates.length - 1]) !== day(dates[0]) ? ` to ${day(dates[dates.length - 1])}` : ''}` : '';
      parts.push(`${plural(late.length, 'asset')} uploaded late${when}`);
    }
    return parts;
}

const MAX_REASONS = 5;

/** Each distinct reason a check failed, most common first, with the tools it hit. */
export function failures(results: Result[]): string[] {
  const found = new Map<string, { reason: string; names: Set<string> }>();
  for (const result of results) {
    if (!result.error) continue;
    // The path differs per tool, and so can the wait GitHub asks for.
    const reason = (result.reasons[0] ?? 'Unknown error').replace(/ for \/repos\/\S+$/, '');
    const key = /^GitHub API rate limit reached/.exec(reason)?.[0] ?? reason;
    const entry = found.get(key) ?? { reason, names: new Set<string>() };
    entry.names.add(result.tool.name);
    found.set(key, entry);
  }
  const sorted = [...found.values()].sort((a, b) => b.names.size - a.names.size);
  const lines = sorted.slice(0, MAX_REASONS).map(({ reason, names }) => `${names.size === 1 ? [...names][0] : plural(names.size, 'tool')}: ${reason}`);
  if (sorted.length > MAX_REASONS) lines.push(`and ${plural(sorted.length - MAX_REASONS, 'other reason')}; --all lists every tool`);
  return lines;
}

export interface Context { version?: string; snapshot?: string | null }

export function table(results: Result[], style: Style, all = false, context: Context = {}): string {
  const paint = painter(style);
  const width = style.width ?? 100;
  const icon = (verdict: Verdict) => icons[verdict][style.unicode ? 0 : 1];
  const dot = style.unicode ? '·' : '-';
  const lines: string[] = [];
  const command = (text: string) => paint(text, 'cyan');
  const checked = results.filter(result => result.release).length;
  // The date alone would hide releases the snapshot does not cover.
  const coverage = () => {
    const covered = results.filter(result => result.snapshot === 'covered').length;
    const total = results.filter(result => result.snapshot).length;
    return total > covered ? ` (covers ${covered} of ${total})` : '';
  };
  const meta = [
    context.version,
    results.length ? plural(results.length, 'tool') : undefined,
    results.length ? plural(checked, 'release') : undefined,
    context.snapshot === undefined || !results.length ? undefined : context.snapshot ? `snapshot ${day(context.snapshot)}${coverage()}` : 'no snapshot yet'
  ].filter(Boolean).join(`  ${dot}  `);
  lines.push('');
  if (meta && 14 + meta.length < width) lines.push(paint('releasedrift', 'bold') + paint(`  ${meta}`, 'dim'), '');
  else lines.push(paint('releasedrift', 'bold'), ...(meta ? [paint(fit(meta, width - 1), 'dim')] : []), '');

  if (!results.length) {
    lines.push('No tools found to check.', '',
      paint('releasedrift looks for Homebrew, Go, Cargo, pipx and Scoop installs.', 'dim'),
      paint('To check release binaries you installed another way, list them in', 'dim'),
      paint('releasedrift.yml:', 'dim'), '',
      '  ' + command('mytool: owner/repo@v1.2.3'), '',
      paint('It is read from the current folder, or pass ', 'dim') + command('--map FILE') + paint('.', 'dim'));
    return lines.join('\n') + '\n';
  }

  const flagged = results.filter(result => result.verdict === 'DRIFTED' || result.verdict === 'MISMATCH')
    .sort((a, b) => order.indexOf(a.verdict) - order.indexOf(b.verdict) || a.tool.name.localeCompare(b.tool.name));
  const badge = (verdict: Verdict) => style.color ? `\u001b[41m\u001b[97m\u001b[1m ${verdict} \u001b[22m\u001b[39m\u001b[49m` : `${icon(verdict)} ${verdict}`;
  const badgeWidth = 2 + Math.max(0, ...flagged.map(result => result.verdict.length));
  for (const result of flagged) {
    const name = `${result.tool.name} ${result.tool.version}`;
    const source = result.tool.source ? `${result.tool.source.owner}/${result.tool.source.repo}` : '';
    const head = badgeWidth + 1 + name.length + (source ? 5 + source.length : 0) <= width - 1;
    lines.push(badge(result.verdict) + ' '.repeat(badgeWidth - result.verdict.length - (style.color ? 2 : 2) + 1) + paint(fit(name, width - badgeWidth - 2), 'bold') + (source && head ? paint(`  ${dot}  ${source}`, 'dim') : ''));
    for (const part of wrap(detail(result), width - badgeWidth - 2)) lines.push(' '.repeat(badgeWidth + 1) + part);
    lines.push('');
  }

  const unmappedTools = results.filter(unmapped);
  const notChecked = results.filter(result => result.verdict === 'UNKNOWN' && !unmapped(result));
  const changed = results.filter(result => result.verdict === 'CHANGED');
  const open = results.filter(result => result.verdict === 'UNPROTECTED');
  const okay = results.filter(result => result.verdict === 'OK');
  if (all) {
    // Every tool on its own line, most important first.
    const rest = [...changed, ...open, ...okay, ...notChecked, ...unmappedTools];
    const nameWidth = Math.min(24, Math.max(0, ...rest.map(result => result.tool.name.length)));
    const versionWidth = Math.min(12, Math.max(0, ...rest.map(result => result.tool.version.length)));
    for (const result of rest) {
      const lead = `${icon(result.verdict)} ${fit(result.tool.name, nameWidth).padEnd(nameWidth)}  ${fit(result.tool.version, versionWidth).padEnd(versionWidth)}  `;
      const colour = result.verdict === 'UNPROTECTED' || result.verdict === 'CHANGED' ? 'yellow' : result.verdict === 'OK' ? 'green' : 'dim';
      lines.push(paint(lead.slice(0, 1), colour) + lead.slice(1) + paint(fit(detail(result), Math.max(12, width - lead.length - 1)), 'dim'));
    }
    if (rest.length) lines.push('');
  } else {
    const groups: [string, string, Result[], keyof typeof codes][] = [
      [icon('CHANGED'), 'changed, not yours', changed, 'yellow'],
      [icon('UNPROTECTED'), 'mutable', open, 'yellow'],
      [icon('OK'), 'immutable', okay, 'green'],
      [icon('UNKNOWN'), 'not checked', notChecked, 'dim'],
      [style.unicode ? '·' : '.', 'not on GitHub', unmappedTools, 'dim']
    ];
    const used = groups.filter(group => group[2].length);
    const labelWidth = Math.max(0, ...used.map(([, label]) => label.length));
    const countWidth = Math.max(0, ...used.map(group => String(group[2].length).length));
    for (const [mark, label, items, colour] of used) {
      const lead = `${mark} ${label.padEnd(labelWidth)}  ${String(items.length).padStart(countWidth)}  `;
      const names = [...new Set(items.map(result => result.tool.name))];
      const room = width - lead.length - 1;
      let kept = names.length;
      const tail = (n: number) => n < names.length ? `, and ${names.length - n} more` : '';
      while (kept > 1 && names.slice(0, kept).join(', ').length + tail(kept).length > room) kept--;
      const list = fit(names.slice(0, kept).join(', ') + tail(kept), room);
      lines.push(paint(lead.slice(0, 1), colour) + paint(lead.slice(1), colour === 'dim' ? 'dim' : 'bold') + paint(list, 'dim'));
    }
    if (used.length) lines.push('');
  }

  const counts = new Map<Verdict, number>();
  for (const result of results) counts.set(result.verdict, (counts.get(result.verdict) ?? 0) + 1);
  const next = (cmd: string, why: string) => {
    const text = `  ${cmd}`;
    lines.push(paint('Next', 'dim') + command(text) + (text.length + 4 + why.length + 3 < width ? paint(`   ${why}`, 'dim') : ''));
  };
  const incomplete = () => {
    const reasons = failures(results);
    if (!reasons.length) return;
    lines.push(paint(fit(`${icon('UNKNOWN')} Some releases could not be checked; the run is incomplete.`, width - 1), 'yellow', 'bold'));
    for (const reason of reasons) for (const part of wrap(reason, width - 3)) lines.push(`  ${part}`);
  };
  if (flagged.length) {
    const deleted = flagged.filter(result => result.signals.some(signal => signal.kind === 'release-deleted'));
    const rest = flagged.filter(result => !deleted.includes(result));
    if (deleted.length) lines.push(paint(fit(`${icon('DRIFTED')} ${deleted.length === 1 ? '1 release was' : `${deleted.length} releases were`} deleted since your snapshot.`, width - 1), 'red', 'bold'));
    if (rest.length) {
      const what = rest.some(result => result.verdict === 'MISMATCH') && !rest.some(result => result.verdict === 'DRIFTED') ? 'disagrees with a pinned hash' : 'changed after publishing';
      const verdict = `${icon('DRIFTED')} ${rest.length === 1 ? '1 release' : `${rest.length} releases`} ${what}.`;
      const aside = ' Often benign; review before acting.';
      lines.push(paint(verdict, 'red', 'bold') + (verdict.length + aside.length < width ? paint(aside, 'dim') : ''));
    }
    incomplete();
    next(`releasedrift --explain ${flagged[0].tool.name}`, 'see each changed asset');
  } else if (changed.length) {
    const verdict = `${icon('CHANGED')} ${changed.length === 1 ? '1 release' : `${changed.length} releases`} changed, but not the files you installed.`;
    lines.push(paint(fit(verdict, width - 1), 'yellow', 'bold'));
    incomplete();
    next(`releasedrift --explain ${changed[0].tool.name}`, 'see what changed');
  } else if (results.some(result => result.error)) {
    incomplete();
    if (!all) next('releasedrift --all', 'see which ones');
  } else if (context.snapshot && results.some(result => result.snapshot === 'missing')) {
    // Saying "All clear" here would hide that new versions are not covered.
    const covered = results.filter(result => result.snapshot === 'covered').length;
    const missing = [...new Set(results.filter(result => result.snapshot === 'missing').map(result => result.tool.name))];
    lines.push(paint(`${icon('OK')} No changes in ${plural(covered, 'release')} from your snapshot.`, 'green', 'bold'));
    const gap = `${icon('CHANGED')} ${missing.length === 1 ? '1 release is' : `${missing.length} releases are`} not in it yet: `;
    lines.push(paint(gap, 'yellow', 'bold') + paint(fit(missing.join(', '), Math.max(12, width - gap.length - 1)), 'dim'));
    next('releasedrift snapshot', 'add new versions to the baseline');
  } else {
    const aside = context.snapshot ? ' No release assets changed since your snapshot.' : checked ? ` No recent changes in ${plural(checked, 'release')}.` : '';
    lines.push(paint(`${icon('OK')} All clear.`, 'green', 'bold') + (aside.length + 12 < width ? paint(aside, 'dim') : ''));
    if (!all && results.length > flagged.length) next('releasedrift --all', 'every tool, one per line');
  }
  return lines.map(line => line.trimEnd()).join('\n') + '\n';
}

/** The --explain view: one tool's evidence, grouped and wrapped for reading. */
export function explainView(results: Result[], style: Style): string {
  const paint = painter(style);
  const width = Math.min(style.width ?? 100, 100);
  const icon = (verdict: Verdict) => icons[verdict][style.unicode ? 0 : 1];
  const bullet = style.unicode ? '•' : '-';
  const dot = style.unicode ? '·' : '-';
  const out: string[] = [''];
  const when = (text: string) => text.replace(/(\d{4}-\d\d-\d\d)T(\d\d:\d\d):\d\d(?:\.\d+)?Z/g, '$1 $2 UTC');
  const block = (lines: string[], indent: number, colour?: keyof typeof codes) => {
    for (const line of lines.map(when)) for (const part of wrap(line, width - indent - 1)) out.push(' '.repeat(indent) + (colour ? paint(part, colour) : part));
  };
  const section = (title: string, items: string[], mark: string, colour?: keyof typeof codes) => {
    if (!items.length) return;
    out.push(paint(title, 'bold'));
    for (const item of items) {
      // "asset: what happened" reads better as the asset on one line and the detail under it.
      const split = /^([^\s:]+): (.+)$/.exec(item);
      const head = split ? split[1] : item;
      out.push(`  ${colour ? paint(mark, colour) : mark} ${fit(head, width - 5)}`);
      if (split) block([split[2]], 4, 'dim');
    }
    out.push('');
  };
  for (const result of results) {
    const flagged = result.verdict === 'DRIFTED' || result.verdict === 'MISMATCH';
    const label = style.color && flagged ? `\u001b[41m\u001b[97m\u001b[1m ${result.verdict} \u001b[22m\u001b[39m\u001b[49m` : paint(`${icon(result.verdict)} ${result.verdict}`, ...tone[result.verdict]);
    out.push(paint(`${result.tool.name} ${result.tool.version}`, 'bold') + '  ' + label + (result.confidence ? paint(`  ${result.confidence} confidence`, 'dim') : ''));
    const where = [
      result.tool.source ? `${result.tool.source.owner}/${result.tool.source.repo}` : 'not mapped to GitHub',
      result.tag ? `tag ${result.tag}` : undefined,
      `found by ${result.tool.evidence.discoverer} (${result.tool.evidence.detail})`
    ].filter(Boolean).join(`  ${dot}  `);
    block([where], 0, 'dim');
    if (result.tool.evidence.assetUrl) block([`download ${result.tool.evidence.assetUrl}`], 0, 'dim');
    if (result.tool.evidence.sha256) block([`pinned SHA-256 ${result.tool.evidence.sha256}`], 0, 'dim');
    out.push('');
    const signals = result.signals.filter(signal => !signal.informational);
    section('Signals', signals.map(signal => `${signal.detail} [${signal.confidence}]`), icon('DRIFTED'), 'red');
    section('Notes', result.signals.filter(signal => signal.informational).map(signal => signal.detail), bullet, 'yellow');
    section('Reasons', result.reasons.filter(reason => !result.signals.some(signal => reason.startsWith(signal.detail))), bullet);
    section('Checked', result.checked, icon('OK'), 'green');
    section('Not checked', result.unchecked, bullet);
    if (flagged) out.push(paint('Late uploads are often benign, such as a signature or build added later.', 'dim'), paint('Compare with the project\'s release notes or ask the maintainers before acting.', 'dim'), '');
  }
  return out.map(line => line.trimEnd()).join('\n') + '\n';
}

/** A one-line progress indicator on stderr, only when stderr is a terminal. */
export function progress(stream: NodeJS.WriteStream, style: Style) {
  if (!stream.isTTY) return { update: (_text: string) => {}, done: () => {} };
  const frames = style.unicode ? ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] : ['-', '\\', '|', '/'];
  const paint = painter(style);
  let frame = 0;
  let text = '';
  const draw = () => stream.write(`\r\u001b[2K${paint(frames[frame++ % frames.length], 'cyan')} ${text}`);
  const timer = setInterval(draw, 80);
  timer.unref();
  return {
    update(next: string) { text = next; draw(); },
    done() { clearInterval(timer); stream.write('\r\u001b[2K'); }
  };
}
