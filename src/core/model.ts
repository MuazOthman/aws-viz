/** The typed model at the centre of aws-viz. Every input becomes this; every output reads from it. */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ShapeRef {
  file: string;
  pageId: string;
  cellId: string;
  pageName?: string;
  /** Position of the page in its file, starting at 0. */
  pageIndex?: number;
  bounds?: Rect;
}

export type Severity = 'error' | 'warning' | 'info';

export interface DiagramEdit {
  /** What to change in the diagram file. Applied by `applyDiagramEdits`. */
  op: 'setProperty' | 'setLabel' | 'setParent' | 'addShape' | 'addEdge';
  shape?: ShapeRef;
  key?: string;
  value?: string;
  /** For addShape / addEdge. */
  kind?: string;
  label?: string;
  from?: string;
  to?: string;
  near?: ShapeRef;
  properties?: Record<string, string>;
}

export interface Diagnostic {
  code: string;
  severity: Severity;
  message: string;
  hint?: string;
  shapes: ShapeRef[];
  fix?: { title: string; edits: DiagramEdit[] };
  /** Line in the source file, for problems found before shapes exist. */
  line?: number;
  file?: string;
}

export type SettingSource = 'shape' | 'container' | 'config' | 'environment' | 'default' | 'inferred' | 'legacy';

export interface Resource {
  /** Stable aws-viz ID, stored in the lock file. */
  id: string;
  /** 'aws.lambda.function', 'aws.dynamodb.table', ... */
  kind: string;
  /** What the diagram shows: "Get Items". */
  label: string;
  /** What the template uses: "GetItems". */
  logicalId: string;
  settings: Record<string, unknown>;
  settingSources: Record<string, SettingSource>;
  /** One resource can appear on several pages. */
  shapes: ShapeRef[];
  containerId?: string;
  /** How this resource was matched to the lock file. */
  match: 'logicalId' | 'shape' | 'name' | 'new';
  /** Rules switched off on this shape with `aws-viz.ignore`, with the reason given. */
  ignored: Record<string, string>;
  /** Settings that `environments` in the config changes for this resource, so its own entry in the template must hold them. */
  variesBy?: string[];
  /** For an HTTP endpoint that is not named with its route: the route on its arrow. */
  route?: { method: string; path: string };
  /** JSON pointer of what it stands for in the template, when it only shows something that is there. Nothing is written for it. */
  existing?: string;
}

export type Intent =
  | 'invoke'
  | 'read'
  | 'write'
  | 'readwrite'
  | 'publish'
  | 'subscribe'
  | 'stream'
  | 'consume'
  | 'trigger'
  | 'route'
  | 'send'
  | 'schedule'
  | 'upload'
  | 'document'
  | 'authorize'
  | 'origin'
  | 'connect'
  | 'start'
  | 'task'
  | 'resolve'
  | 'deliver'
  | 'forward';

export interface Grant {
  /** Resource.id of the principal that receives the permission. */
  principal: string;
  actions: string[];
  /** ARNs in CloudFormation `Fn::Sub` form, for example `${Items.Arn}/index/*`. */
  resources: string[];
  conditions?: Record<string, unknown>;
  /** Resource.id the permission is on, for display. */
  target?: string;
  /** Narrowing shown after the target name, for example `out/*`. */
  scope?: string;
}

export interface Connection {
  id: string;
  from: string;
  to: string;
  intent: Intent;
  /** The label as drawn, after HTML is removed. */
  label: string;
  /** The verb from the label, if one was given. */
  verb?: string;
  options: Record<string, unknown>;
  /** key=value pairs that are not options of the rule: event patterns and subscription filters. */
  filters: Record<string, string[]>;
  grants: Grant[];
  shapes: ShapeRef[];
  /** Name of the event in the template, when it is not the one aws-viz would choose. Set by import. */
  eventName?: string;
  /**
   * JSON pointer of what it stands for in the template, when it only shows something that is there. Nothing is written
   * for it, and it has no `grants`: what the template allows can be narrower than what an arrow would give.
   */
  existing?: string;
  /** With `existing`: what the arrow would give, to know which access in the template it stands for. */
  shows?: Grant[];
  /** With `existing`: the plan found that it is not in the template, so nothing creates it (AVZ606). */
  missing?: boolean;
}

export interface Container {
  id: string;
  /** 'aws.vpc', 'stack', 'group', 'account', 'region', ... */
  kind: string;
  label: string;
  logicalId: string;
  settings: Record<string, unknown>;
  shapes: ShapeRef[];
  parentId?: string;
  /** For a stack box: the logical ID of its nested stack, once that is fixed by the lock file or by a `logicalId` property. */
  stackId?: string;
  /** JSON pointer of what it stands for in the template, when it only shows something that is there. It is then a plain `group`. */
  existing?: string;
}

/** A shape or arrow that was read but is not part of the model, with the reason. */
export interface Unused {
  shape: ShapeRef;
  what: 'decoration' | 'unknown-aws-shape' | 'dangling-arrow' | 'unsupported-connection' | 'unnamed' | 'label';
  detail?: string;
}

export interface AppModel {
  schemaVersion: 1;
  resources: Resource[];
  connections: Connection[];
  containers: Container[];
  diagnostics: Diagnostic[];
  /** Everything read from the diagram that did not become a resource or connection. */
  unused: Unused[];
  /** Counts of what was read, so that "every shape is used or reported" can be checked. */
  stats: { files: number; pages: number; shapes: number; arrows: number };
}

// ---------------------------------------------------------------------------------------------
// Change set (section 4.8)

export interface ValueChange {
  /** JSON pointer in template.yaml, or a setting name. */
  path: string;
  before?: unknown;
  after?: unknown;
  source?: SettingSource;
  note?: string;
  /** The template it is in, if that is not the main one, or if a whole resource leaves it. */
  file?: string;
}

/** A change to a part of the template that belongs to no single shape, such as Globals, a parameter or the HTTP API. */
export type SharedChange = ValueChange;

export interface Conflict {
  path: string;
  file: string;
  base: unknown;
  current: unknown;
  desired: unknown;
  resourceId?: string;
  message: string;
}

export type ResourceOp = 'add' | 'update' | 'remove' | 'relabel' | 'replace';

export interface ResourceChange {
  op: ResourceOp;
  resourceId: string;
  logicalId: string;
  label: string;
  kind: string;
  stateful: boolean;
  dataLoss: 'none' | 'orphaned' | 'destroyed';
  details: ValueChange[];
  note?: string;
  /** With 'replace': the resource stays, but what it holds is replaced. */
  inPlace?: true;
}

export interface FileChange {
  path: string;
  op: 'create' | 'edit' | 'delete' | 'move';
  before?: string;
  after?: string;
  from?: string;
  owner: 'aws-viz' | 'user' | 'shared';
}

/** A change that no shape or arrow stands for: a box, or a part of the template that the config or a box decides. */
export interface OtherChange {
  op: 'add' | 'update' | 'remove';
  name: string;
  /** What it is, in words or as a CloudFormation type. */
  what: string;
  /** What changed, for `update`. */
  details: ValueChange[];
}

export interface ChangeSet {
  resources: ResourceChange[];
  /** Missing when two models are compared, because only a plan has a template. */
  shared?: SharedChange[];
  /** Only in a comparison of two versions, and only if there are any. */
  other?: OtherChange[];
  permissions: { added: Grant[]; removed: Grant[] };
  files: FileChange[];
  conflicts: Conflict[];
  diagnostics: Diagnostic[];
  /** Apply refuses if files changed since the plan. */
  inputHash: string;
  summary: { resources: number; connections: number; diagrams: string[] };
}
