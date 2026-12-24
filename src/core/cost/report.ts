/** Text, Markdown and diagram labels for a cost estimate. Pure: data in, text out. */
import { compareStrings } from '../util';
import type { CostEstimate, CostRow } from './estimate';

function thousands(n: number): string {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** "$0", "<$0.01", "$2.48", "$1,234". */
export function formatMoney(n: number): string {
  if (n === 0) return '$0';
  if (n < 0.005) return '<$0.01';
  if (n < 100) return `$${n.toFixed(2)}`;
  return `$${thousands(n)}`;
}

/** As short as it can be read: "$12", "$2.48", "$1.2K", "$3.4M". */
export function shortMoney(n: number): string {
  const trim = (x: number, digits: number) => String(Number(x.toFixed(digits)));
  if (n === 0) return '$0';
  if (n < 0.005) return '<$0.01';
  if (n < 10) return Number.isInteger(Number(n.toFixed(2))) ? `$${Math.round(n)}` : `$${n.toFixed(2)}`;
  if (n < 999.5) return `$${Math.round(n)}`;
  if (n < 999500) return `$${trim(n / 1e3, 1)}K`;
  if (n < 999500000) return `$${trim(n / 1e6, 1)}M`;
  return `$${trim(n / 1e9, 1)}B`;
}

const isRange = (r: { low: number; high: number }) => r.low !== r.high;

function kindName(kind: string): string {
  const parts = kind.split('.');
  return parts.length >= 3 ? `${parts[1]} ${parts.slice(2).join(' ')}` : kind;
}

function pad(cells: string[][], rightAligned: Set<number>): string[] {
  const widths = cells[0].map((_, i) => Math.max(...cells.map((row) => row[i].length)));
  return cells.map((row) => row.map((cell, i) => (rightAligned.has(i) ? cell.padStart(widths[i]) : cell.padEnd(widths[i]))).join('  ').trimEnd());
}

/** One line, with control characters removed, for text output. */
function plain(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001F\u007F-\u009F]+/g, ' ').trim();
}

/** The estimate as an aligned text table, with the price date, how each number was worked out, and what is left out. */
export function formatCost(estimate: CostEstimate): string {
  const lines: string[] = [];
  lines.push(`Estimated monthly cost in ${estimate.region} (US dollars, AWS prices of ${estimate.priceDate})`);
  for (const w of estimate.warnings) lines.push(`  ! ${w}`);
  lines.push('');
  if (estimate.rows.length === 0) lines.push('  The diagram has no resources.');
  else {
    const anyRange = estimate.rows.some((r) => r.estimated && r.basis === 'range');
    const table: string[][] = [['Resource', 'Kind', 'Low', anyRange ? 'Medium' : 'A month', 'High', 'From']];
    const cells = (r: { low: number; medium: number; high: number }, range: boolean) => [range ? formatMoney(r.low) : '', formatMoney(r.medium), range ? formatMoney(r.high) : ''];
    for (const r of estimate.rows) {
      if (!r.estimated) table.push([plain(r.logicalId), kindName(r.kind), '', 'not estimated', '', '']);
      else table.push([plain(r.logicalId), kindName(r.kind), ...cells(r, r.basis === 'range'), r.basis === 'range' ? 'range: usage not given' : 'usage']);
    }
    table.push(['Total', '', ...cells(estimate.totals, isRange(estimate.totals)), estimate.notEstimated.length > 0 ? `without ${estimate.notEstimated.length} not estimated` : '']);
    const out = pad(table, new Set([2, 3, 4]));
    const rule = '-'.repeat(Math.max(...out.map((l) => l.length)));
    lines.push(`  ${out[0]}`, `  ${rule}`, ...out.slice(1, -1).map((l) => `  ${l}`), `  ${rule}`, `  ${out[out.length - 1]}`);
    lines.push('', 'How each number was worked out');
    for (const r of estimate.rows) {
      lines.push(`  ${plain(r.logicalId)}${plain(r.label) !== r.logicalId ? ` (${plain(r.label)})` : ''}`);
      for (const a of r.assumptions) lines.push(`    - ${plain(a)}`);
      for (const e of r.excluded ?? []) lines.push(`    - Not included: ${plain(e)}.`);
    }
  }
  if (estimate.diagnostics.length > 0) {
    lines.push('', 'Usage that could not be used');
    for (const d of estimate.diagnostics) lines.push(`  ${d.code}  ${plain(d.message)}${d.hint ? ` ${plain(d.hint)}` : ''}`);
  }
  lines.push('', 'Assumptions');
  for (const a of estimate.assumptions) lines.push(`  - ${a}`);
  lines.push('', 'Not included in any number');
  for (const e of estimate.excluded) lines.push(`  - ${e}`);
  lines.push('', 'This is an estimate, not a quote. Your bill depends on real usage.');
  return lines.join('\n') + '\n';
}

/**
 * Text that Markdown shows as written: no formatting, links, HTML, table cells, mentions or line breaks
 * can come out of a label.
 */
export function escapeMarkdown(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, ' ')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/[\\`*_{}[\]()#+\-.!|~$=:/"']/g, (ch) => `&#${ch.charCodeAt(0)};`)
      .replace(/@/g, '&#64;')
      .trim()
  );
}

function costText(r: { low: number; medium: number; high: number }, range: boolean): string {
  const money = (n: number) => formatMoney(n).replace('<', '&lt;');
  return range ? `${money(r.low)} – ${money(r.high)} (medium ${money(r.medium)})` : money(r.medium);
}

function signed(n: number): string {
  if (Math.abs(n) < 0.005) return 'no change';
  return `${n > 0 ? '+' : '−'}${formatMoney(Math.abs(n)).replace('<', '&lt;')}`;
}

function changeText(before: CostRow | undefined, after: CostRow | undefined): string {
  if (!before && after) return after.estimated ? `new: ${signed(after.medium)}` : 'new';
  if (before && !after) return before.estimated ? `removed: ${signed(-before.medium)}` : 'removed';
  if (!before || !after) return '';
  if (!before.estimated && !after.estimated) return '';
  if (before.estimated !== after.estimated) return after.estimated ? 'now estimated' : 'no longer estimated';
  const delta = signed(after.medium - before.medium);
  if (after.basis === 'range' || before.basis === 'range') {
    const same = before.low === after.low && before.high === after.high && before.medium === after.medium;
    return same ? 'no change' : `${delta} at medium usage (was ${costText(before, before.basis === 'range')})`;
  }
  return delta;
}

/**
 * The estimate as a Markdown table, for a pull request comment. With `before` (the estimate of the
 * earlier diagram) every row also shows how its cost changed. Labels are escaped.
 */
export function costMarkdown(estimate: CostEstimate, before?: CostEstimate): string {
  const lines: string[] = [];
  lines.push(`### Estimated monthly cost`, '');
  const safe = (text: string) => (/^[A-Za-z0-9-]+$/.test(text) ? text : escapeMarkdown(text));
  lines.push(`Region ${safe(estimate.region)}, US dollars, AWS prices of ${safe(estimate.priceDate)}.`);
  for (const w of estimate.warnings) lines.push('', `> **Warning:** ${escapeMarkdown(w)}`);
  lines.push('');
  const earlier = new Map<string, CostRow>();
  for (const r of before?.rows ?? []) earlier.set(r.resourceId, r);
  const byLogicalId = new Map((before?.rows ?? []).map((r) => [r.logicalId, r]));
  const matched = new Set<CostRow>();
  const head = before ? ['Resource', 'Kind', 'A month', 'Change'] : ['Resource', 'Kind', 'A month'];
  lines.push(`| ${head.join(' | ')} |`, `|${head.map((_, i) => (i >= 2 ? ' ---: ' : ' --- ')).join('|')}|`);
  const rowLine = (r: CostRow, cost: string, change: string) => {
    const label = r.label !== r.logicalId ? ` (${escapeMarkdown(r.label)})` : '';
    return `| ${escapeMarkdown(r.logicalId)}${label} | ${escapeMarkdown(kindName(r.kind))} | ${cost} |${before ? ` ${change} |` : ''}`;
  };
  for (const r of estimate.rows) {
    const was = earlier.get(r.resourceId) ?? byLogicalId.get(r.logicalId);
    if (was) matched.add(was);
    lines.push(rowLine(r, r.estimated ? costText(r, r.basis === 'range') : 'not estimated', before ? changeText(was, r) : ''));
  }
  const removed = (before?.rows ?? []).filter((r) => !matched.has(r)).sort((a, b) => compareStrings(a.logicalId, b.logicalId));
  for (const r of removed) lines.push(rowLine(r, '—', changeText(r, undefined)));
  const total = costText(estimate.totals, isRange(estimate.totals));
  const totalChange = before ? (isRange(estimate.totals) || isRange(before.totals) ? `${signed(estimate.totals.medium - before.totals.medium)} at medium usage` : signed(estimate.totals.medium - before.totals.medium)) : '';
  lines.push(`| **Total** | | **${total}** |${before ? ` **${totalChange}** |` : ''}`);
  lines.push('');
  if (estimate.notEstimated.length > 0) {
    lines.push(`Not estimated, and not in the total: ${estimate.notEstimated.map(escapeMarkdown).join(', ')}.`, '');
  }
  if (estimate.rows.some((r) => r.estimated && r.basis === 'range')) {
    lines.push('A range means no usage is given for that resource: it shows low to high usage. Add `cost.*` properties to the shapes for one number.', '');
  }
  for (const d of estimate.diagnostics) lines.push(`- ${escapeMarkdown(d.code)}: ${escapeMarkdown(d.message)}${d.hint ? ` ${escapeMarkdown(d.hint)}` : ''}`);
  if (estimate.diagnostics.length > 0) lines.push('');
  lines.push('<details><summary>How each number was worked out</summary>', '');
  for (const r of estimate.rows) {
    lines.push(`- **${escapeMarkdown(r.logicalId)}**`);
    for (const a of r.assumptions) lines.push(`  - ${escapeMarkdown(a)}`);
    for (const e of r.excluded ?? []) lines.push(`  - Not included: ${escapeMarkdown(e)}`);
  }
  lines.push('', '</details>', '', '<details><summary>Assumptions, and what is not included</summary>', '');
  // These lists are aws-viz's own text and hold nothing from the diagram, so they are not escaped.
  for (const a of estimate.assumptions) lines.push(`- ${a.replace(/\*/g, '\\*')}`);
  lines.push('', 'Not included in any number:', '');
  for (const e of estimate.excluded) lines.push(`- ${e}`);
  lines.push('', '</details>', '', 'This is an estimate, not a quote.');
  return lines.join('\n') + '\n';
}

/**
 * Short labels for the diagram, by resource ID: `$12/mo`, `$1–$340/mo`, `not estimated`.
 * Pass the result as the `overlays` option of the SVG renderer.
 */
export function costOverlays(estimate: CostEstimate): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of estimate.rows) {
    if (!r.estimated) out[r.resourceId] = 'not estimated';
    else if (r.kind === 'client') continue;
    else if (r.basis === 'range' && isRange(r)) out[r.resourceId] = `${shortMoney(r.low)}–${shortMoney(r.high)}/mo`;
    else out[r.resourceId] = `${shortMoney(r.medium)}/mo`;
  }
  return out;
}
