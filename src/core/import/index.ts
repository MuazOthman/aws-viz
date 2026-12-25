import { readYaml } from '../yaml/cfn';
import { writeDrawio } from './drawio-writer';
import type { LayoutOptions } from './layout';
import { importToPages } from './pages';
import { importTemplate } from './template';
import { IMPORT_CODES, ImportOptions, ImportResult } from './types';

export * from './types';
export { importTemplate } from './template';
export { layout, LAYOUT_DEFAULTS } from './layout';
export type { LayoutEdge, LayoutNode, LayoutOptions, LayoutPage, LayoutResult, PlacedNode } from './layout';
export { writeDrawio, styleForKind, escapeAttribute, GENERIC_STYLE, EDGE_STYLE, LIKELY_EDGE_STYLE } from './drawio-writer';
export type { DrawioEdge, DrawioPage, DrawioShape } from './drawio-writer';
export { importToPages, drawioShape, drawioEdge, shapeCellId, edgeCellId, SHAPE_SIZE, GENERIC_SIZE } from './pages';
export { updateDiagram, UNMATCHED_PROPERTY, UNMATCHED_STYLE } from './update';
export type { UpdateOptions, UpdateResult } from './update';

/** Reads the text of a template: JSON (as the AWS CLI returns it) or YAML with CloudFormation tags. */
export function parseTemplateText(text: string): { value: unknown; errors: string[] } {
  if (/^\s*\{/.test(text)) {
    try {
      return { value: JSON.parse(text) as unknown, errors: [] };
    } catch {
      // Not JSON after all: YAML flow syntax also starts with a brace.
    }
  }
  const read = readYaml(text);
  return { value: read.value, errors: read.errors };
}

export interface ImportToDrawioOptions extends ImportOptions {
  layout?: LayoutOptions;
}

/** Template text in, draw.io text out, with the list of what was imported and what needs a look. */
export function importToDrawio(templateText: string, options: ImportToDrawioOptions): { drawio: string; result: ImportResult } {
  const parsed = parseTemplateText(templateText);
  if (parsed.errors.length > 0) {
    const result: ImportResult = {
      resources: [],
      connections: [],
      notes: [{ code: IMPORT_CODES.unreadable, severity: 'error', message: `${options.file ?? 'The template'} could not be read: ${parsed.errors[0]}`, shapes: [], ...(options.file ? { file: options.file } : {}) }],
    };
    return { drawio: writeDrawio(importToPages(result, options.catalog, options.layout)), result };
  }
  const result = importTemplate(parsed.value, options);
  return { drawio: writeDrawio(importToPages(result, options.catalog, options.layout)), result };
}
