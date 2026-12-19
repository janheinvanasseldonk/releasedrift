import type { Result, Signal, Verdict } from './types.js';

export interface Style { color: boolean; unicode: boolean; width?: number }

/** Colour only for a terminal, never when NO_COLOR is set; FORCE_COLOR overrides. */
export function detectStyle(stream: NodeJS.WriteStream, env: NodeJS.ProcessEnv = process.env): Style {
  const forced = env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '0';
  const color = forced || (!!stream.isTTY && env.NO_COLOR === undefined && env.TERM !== 'dumb');
  return { color, unicode: env.TERM !== 'dumb' && process.platform !== 'win32' || !!env.WT_SESSION, width: stream.isTTY ? stream.columns : undefined };
}

const codes = { bold: [1, 22], dim: [2, 22], red: [31, 39], green: [32, 39], yellow: [33, 39], cyan: [36, 39] } as const;
type Paint = (text: string, ...names: (keyof typeof codes)[]) => string;
const painter = (style: Style): Paint => (text, ...names) =>
  style.color && text ? names.reduce((value, name) => `\u001b[${codes[name][0]}m${value}\u001b[${codes[name][1]}m`, text) : text;

const order: Verdict[] = ['MISMATCH', 'DRIFTED', 'UNPROTECTED', 'OK', 'UNKNOWN'];
const tone: Record<Verdict, (keyof typeof codes)[]> = { MISMATCH: ['red', 'bold'], DRIFTED: ['red', 'bold'], UNPROTECTED: ['yellow'], OK: ['green'], UNKNOWN: ['dim'] };
const icons: Record<Verdict, [string, string]> = { MISMATCH: ['✖', 'X'], DRIFTED: ['✖', 'X'], UNPROTECTED: ['▲', '!'], OK: ['✔', '+'], UNKNOWN: ['?', '?'] };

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
  const old = result.signals.filter(signal => signal.informational && signal.kind === 'late-update').length;
  const suffix = old ? ` · ${plural(old, 'old late upload')}` : '';
  const byKind = (kind: Signal['kind']) => counted.filter(signal => signal.kind === kind);
  if (result.verdict === 'MISMATCH') {
    const scoop = result.tool.evidence.discoverer === 'scoop';
    const assets = byKind(scoop ? 'scoop-mismatch' : 'homebrew-mismatch').map(signal => signal.asset).filter(Boolean);
    return `${scoop ? 'Scoop' : 'Homebrew'} pin differs from GitHub digest for ${assets.join(', ') || 'an asset'}`;
  }
  if (result.verdict === 'DRIFTED') {
    const parts: string[] = [];
    const snapshot = byKind('snapshot-change');
    if (snapshot.length) parts.push(`${plural(snapshot.length, 'change')} since snapshot`);
    const late = byKind('late-update');
    if (late.length) {
      const dates = late.map(signal => /(?:uploaded|updated) (\S+),/.exec(signal.detail)?.[1]).filter((value): value is string => !!value).sort();
      const when = dates.length ? ` on ${day(dates[0])}${day(dates[dates.length - 1]) !== day(dates[0]) ? ` to ${day(dates[dates.length - 1])}` : ''}` : '';
      parts.push(`${plural(late.length, 'asset')} uploaded late${when}`);
    }
    return `${parts.join('; ') || result.reasons[0] || 'drift detected'}${result.confidence ? `, ${result.confidence} confidence` : ''}`;
  }
  if (result.verdict === 'UNPROTECTED') return `mutable release${suffix}`;
  if (result.verdict === 'OK') return `immutable release${suffix}`;
  const reason = result.reasons[0] ?? 'not checked';
  return reason.charAt(0).toLowerCase() + reason.slice(1);
}

export function table(results: Result[], style: Style, all = false): string {
  if (!results.length) return 'No supported installed tools found. Add releasedrift.yml or use --map FILE.\n';
  const paint = painter(style);
  const icon = (verdict: Verdict) => icons[verdict][style.unicode ? 0 : 1];
  // By default only results that need attention get a row; the rest are grouped.
  const grouped = (result: Result) => !all && (result.verdict === 'UNPROTECTED' || result.verdict === 'OK');
  const shown = results.filter(result => !unmapped(result) && !grouped(result))
    .sort((a, b) => order.indexOf(a.verdict) - order.indexOf(b.verdict) || a.tool.name.localeCompare(b.tool.name) || a.tool.version.localeCompare(b.tool.version));
  const hidden = results.filter(unmapped);
  const lines: string[] = [];
  if (shown.length) {
    const source = (result: Result) => result.tool.source ? `${result.tool.source.owner}/${result.tool.source.repo}` : 'unmapped';
    const cap = (values: string[], header: string, max: number) => Math.min(max, Math.max(header.length, ...values.map(value => value.length)));
    interface Column { header: string; width: number; value: (result: Result) => string; bold?: boolean }
    const columns: Column[] = [
      { header: 'TOOL', width: cap(shown.map(result => result.tool.name), 'TOOL', 24), value: result => result.tool.name, bold: true },
      { header: 'VERSION', width: cap(shown.map(result => result.tool.version), 'VERSION', 14), value: result => result.tool.version },
      { header: 'SOURCE', width: cap(shown.map(source), 'SOURCE', 32), value: source }
    ];
    const verdictWidth = 2 + Math.max(...shown.map(result => result.verdict.length));
    const total = () => verdictWidth + columns.reduce((sum, column) => sum + column.width + 2, 0) + 2;
    // On narrow terminals drop or shrink columns instead of wrapping rows.
    if (style.width) {
      const shrink = [
        () => { const i = columns.findIndex(column => column.header === 'SOURCE'); if (i < 0) return false; columns.splice(i, 1); return true; },
        () => { const tool = columns[0]; if (tool.width <= 14) return false; tool.width = Math.max(4, 14); return true; },
        () => { const version = columns.find(column => column.header === 'VERSION'); if (!version || version.width <= 10) return false; version.width = 10; return true; },
        () => { const i = columns.findIndex(column => column.header === 'VERSION'); if (i < 0) return false; columns.splice(i, 1); return true; }
      ];
      // Shrink while the detail column would be narrower than 40; only drop VERSION below 24.
      shrink.forEach((step, i) => { if (total() + (i === shrink.length - 1 ? 24 : 40) > style.width!) step(); });
    }
    const room = style.width ? Math.max(12, style.width - total() - 1) : Infinity;
    const cell = (text: string, width: number) => fit(text, width).padEnd(width);
    lines.push(paint([fit('VERDICT', verdictWidth).padEnd(verdictWidth), ...columns.map(column => cell(column.header, column.width)), 'DETAIL'].join('  '), 'dim'));
    for (const result of shown) {
      const important = result.verdict === 'DRIFTED' || result.verdict === 'MISMATCH';
      const verdict = paint(`${icon(result.verdict)} ${result.verdict}`.padEnd(verdictWidth), ...tone[result.verdict]);
      const cells = columns.map(column => paint(cell(column.value(result), column.width), ...(column.bold ? (important ? ['bold'] as const : []) : ['dim'] as const)));
      if (!important) {
        lines.push([verdict, ...cells, paint(fit(detail(result), room), 'dim')].join('  ').trimEnd());
        continue;
      }
      // Flagged rows wrap their detail under the DETAIL column instead of cutting it off.
      const wrapped = wrap(detail(result), room);
      lines.push([verdict, ...cells, wrapped[0]].join('  ').trimEnd());
      const indent = ' '.repeat(total() - 0);
      for (const rest of wrapped.slice(1)) lines.push(indent + rest);
    }
  }
  const group = (items: Result[], label: string, colour: (keyof typeof codes)[], nameStyle: (keyof typeof codes)[]) => {
    if (!items.length) return;
    const names = [...new Set(items.map(result => result.tool.name))];
    const head = `${label}: `;
    const room = style.width ? Math.max(20, style.width - head.length - 1) : Infinity;
    let list = names.join(', ');
    if (list.length > room) {
      // Cut at a name boundary and say how many were left out.
      let kept = names.length;
      const tail = (n: number) => `, and ${names.length - n} more`;
      while (kept > 1 && names.slice(0, kept).join(', ').length + tail(kept).length > room) kept--;
      list = names.slice(0, kept).join(', ') + tail(kept);
    }
    lines.push(paint(head, ...colour) + paint(list, ...nameStyle));
  };
  const okay = results.filter(result => grouped(result) && result.verdict === 'OK');
  const open = results.filter(result => grouped(result) && result.verdict === 'UNPROTECTED');
  if ((okay.length || open.length || hidden.length) && lines.length) lines.push('');
  group(open, `${icon('UNPROTECTED')} ${open.length} mutable`, tone.UNPROTECTED, ['dim']);
  group(okay, `${icon('OK')} ${okay.length} immutable`, tone.OK, ['dim']);
  group(hidden, `${icon('UNKNOWN')} ${hidden.length} not on GitHub`, ['dim'], ['dim']);
  const counts = new Map<Verdict, number>();
  for (const result of results) counts.set(result.verdict, (counts.get(result.verdict) ?? 0) + 1);
  const summary = order.filter(verdict => counts.has(verdict)).map(verdict => paint(`${icon(verdict)} ${counts.get(verdict)} ${verdict.toLowerCase()}`, ...tone[verdict]));
  lines.push('', summary.join(paint('  ·  ', 'dim')));
  const problem = counts.has('DRIFTED') || counts.has('MISMATCH');
  const more = !all && (okay.length || open.length) ? ' --all lists every tool.' : '';
  const hint = (problem ? 'Review flagged tools with --explain TOOL before acting; many late uploads are benign.' : 'Use --explain TOOL for evidence, notes and what was not checked.') + more;
  lines.push(paint(style.width && hint.length >= style.width ? (problem ? 'Review flagged tools with --explain TOOL.' : 'Details: --explain TOOL.') + (more && style.width > 60 ? more : '') : hint, 'dim'));
  return lines.join('\n') + '\n';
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
