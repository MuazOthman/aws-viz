import { readYaml } from '../yaml/cfn.js';
import { writeDrawio } from './drawio-writer.js';
import type { LayoutOptions } from './layout.js';
import { importToPages } from './pages.js';
import { importTemplate } from './template.js';
import { IMPORT_CODES, ImportOptions, ImportResult } from './types.js';

export * from './types.js';
export { importTemplate } from './template.js';
export { layout, LAYOUT_DEFAULTS } from './layout.js';
export type { LayoutEdge, LayoutNode, LayoutOptions, LayoutPage, LayoutResult, PlacedNode } from './layout.js';
export { writeDrawio, styleForKind, escapeAttribute, GENERIC_STYLE, EDGE_STYLE, LIKELY_EDGE_STYLE } from './drawio-writer.js';
export type { DrawioEdge, DrawioPage, DrawioShape } from './drawio-writer.js';
export { importToPages, drawioShape, drawioEdge, shapeCellId, edgeCellId, SHAPE_SIZE, GENERIC_SIZE } from './pages.js';
export { updateDiagram, UNMATCHED_STYLE } from './update.js';
export { EVENT_PROPERTY, EXISTING_PROPERTY, UNMATCHED_PROPERTY } from '../build.js';
export type { UpdateOptions, UpdateResult } from './update.js';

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
