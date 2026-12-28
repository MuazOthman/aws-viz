import { countBySeverity, formatDiagnostic, sortDiagnostics } from '../diagnostics.js';
import type { Catalog } from '../kinds/registry.js';
import type { Diagnostic, Severity } from '../model.js';
import { AREA_TITLES, AREAS } from './codes.js';
import type { ReviewArea } from './context.js';
import { rulesFor } from './engine.js';

export interface ReviewGroup {
  area: ReviewArea | 'other';
  title: string;
  findings: Diagnostic[];
  counts: Record<Severity, number>;
}

/** Findings by area, in a fixed order. Areas without findings are left out. */
export function groupByArea(findings: Diagnostic[], catalog?: Catalog): ReviewGroup[] {
  const areas = new Map(rulesFor(catalog).map((r) => [r.code, r.area]));
  const sorted = sortDiagnostics(findings);
  const groups: ReviewGroup[] = [];
  for (const area of [...AREAS, 'other' as const]) {
    const list = sorted.filter((d) => (areas.get(d.code) ?? 'other') === area);
    if (list.length > 0) groups.push({ area, title: area === 'other' ? 'Other' : AREA_TITLES[area], findings: list, counts: countBySeverity(list) });
  }
  return groups;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function countsText(counts: Record<Severity, number>): string {
  const parts = [
    ...(counts.error > 0 ? [plural(counts.error, 'error', 'errors')] : []),
    ...(counts.warning > 0 ? [plural(counts.warning, 'warning', 'warnings')] : []),
    ...(counts.info > 0 ? [plural(counts.info, 'note', 'notes')] : []),
  ];
  return parts.length > 0 ? parts.join(', ') : 'nothing';
}

const MARK: Record<Severity, string> = { error: 'error  ', warning: 'warning', info: 'note   ' };

/** Plain text report: findings grouped by area, with counts. */
export function formatReview(findings: Diagnostic[], catalog?: Catalog): string {
  if (findings.length === 0) return 'Review: no findings.\n';
  const lines: string[] = [];
  for (const group of groupByArea(findings, catalog)) {
    lines.push(`${group.title} (${countsText(group.counts)})`);
    for (const d of group.findings) {
      lines.push(`  ${MARK[d.severity]}  ${formatDiagnostic(d).replace(/\n {12}/g, '\n                   ')}`);
      if (d.fix) lines.push(`                   Fix: ${d.fix.title}`);
    }
    lines.push('');
  }
  lines.push(`Review: ${plural(findings.length, 'finding', 'findings')} (${countsText(countBySeverity(findings))}).`);
  return lines.join('\n') + '\n';
}
