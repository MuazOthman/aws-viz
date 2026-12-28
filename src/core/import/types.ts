import type { Catalog } from '../kinds/registry.js';
import type { Diagnostic } from '../model.js';

/** The kind given to a resource aws-viz has no service definition for. It is shown, not managed. */
export const GENERIC_KIND = 'generic';

/** Codes of the notes an import can return. */
export const IMPORT_CODES = {
  /** A resource has no service definition and became a generic box. */
  generic: 'AVZ601',
  /** An arrow rests on weak evidence and should be confirmed. */
  likely: 'AVZ602',
  /** Something in the template could not be expressed in the diagram. */
  notImported: 'AVZ603',
  /** The template itself could not be used. */
  unreadable: 'AVZ604',
  /** An arrow shows something of the template that `generate` leaves as it is. */
  kept: 'AVZ605',
} as const;

export interface ImportOptions {
  catalog: Catalog;
  /** Name of the template file, used in notes. */
  file?: string;
  /** The template was written from Terraform state, so there is no template that `generate` could change. */
  fromState?: boolean;
}

export interface ImportedResource {
  /** The name that identifies the shape. For resources in the template, their logical ID. */
  logicalId: string;
  /** A kind of the catalog, or 'generic'. */
  kind: string;
  /** What the shape shows. */
  label: string;
  /** CloudFormation type, when the shape stands for one resource of the template. */
  cfnType?: string;
  /** Settings as they are written on the shape: `key=value`, with map settings as `prefix.key`. */
  properties: Record<string, string>;
  /** False for generic boxes: aws-viz shows them but does not generate them. */
  managed: boolean;
  /** Logical IDs of helper resources that this shape stands for as well. */
  folded: string[];
  /** JSON pointer of what the shape was read from. */
  pointer: string;
}

export type EvidenceKind = 'event' | 'subscription' | 'policy' | 'environment' | 'dependsOn';

export interface Evidence {
  kind: EvidenceKind;
  detail: string;
  /** JSON pointer into the template. */
  pointer: string;
}

export interface ImportedConnection {
  /** `logicalId` of the shapes at each end. */
  from: string;
  to: string;
  /** The label, in the syntax arrows use: a verb or route, then `key=value` lines. */
  label: string;
  evidence: Evidence[];
  /** 'likely' arrows rest only on weak evidence and are drawn dashed. */
  confidence: 'certain' | 'likely';
  /** Properties of the arrow that tie it to what the template already has. */
  properties?: Record<string, string>;
  /** Logical IDs of helper resources this arrow stands for. */
  folded: string[];
}

export interface ImportResult {
  resources: ImportedResource[];
  connections: ImportedConnection[];
  notes: Diagnostic[];
}

/** One resource of a template, as far as the importer needs it. */
export interface RawResource {
  id: string;
  type: string;
  properties: Record<string, unknown>;
  body: Record<string, unknown>;
}
