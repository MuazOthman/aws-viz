import { Diagnostics } from '../diagnostics';
import { AppModel, Connection, Container, Intent, Resource } from '../model';
import { SettingsSchema } from '../settings';
import type { Config } from '../config';
import type { TemplateBuilder } from '../emit/template';

export type ShapeMatcher = string | { resIcon: string } | { grIcon: string };

/** What a service definition can look at while the model is being built. */
export interface ModelContext {
  model: AppModel;
  config: Config;
  catalog: Catalog;
  diagnostics: Diagnostics;
  resource(id: string): Resource;
  outgoing(r: Resource): Connection[];
  incoming(r: Resource): Connection[];
  kindOf(r: Resource): KindDefinition;
  byName(name: string): Resource | undefined;
  container(id: string | undefined): Container | undefined;
  /** `${LogicalId}` or a literal, as used inside Fn::Sub. */
  refSub(r: Resource): string;
  /** `${LogicalId.Arn}` or a literal ARN, as used inside Fn::Sub. */
  arnSub(r: Resource): string;
  diag(code: string, message: string, on: Array<Resource | Connection>, hint?: string, fix?: import('../model').Diagnostic['fix']): void;
}

/** What an emitter can look at. Emitters only read the model; they never change it. */
export interface EmitContext extends ModelContext {
  t: TemplateBuilder;
  /** CloudFormation value for a reference: `{ Ref: X }` or a literal. */
  ref(r: Resource): unknown;
  arn(r: Resource): unknown;
  /** Turns an Fn::Sub string into the simplest CloudFormation value. */
  sub(text: string): unknown;
}

/** How generated handler code reaches a resource of a kind that functions can point at. */
export interface SdkSpec {
  /** Added to the logical ID to name the environment variable: 'QueueUrl' gives OrdersQueueUrl. */
  env: string;
  /** Variable exported from the generated TypeScript file. */
  client: string;
  imports: string[];
  declaration: string;
  packages: string[];
  /** Python: a line that creates the boto3 client, such as `sqs = boto3.client("sqs")`. */
  pyClient: string;
  /** One-line reminder placed in a new handler. `envProp` is the property of `env` to use. */
  hint(label: string, envProp: string, c: Connection): string;
  pyHint(label: string, envProp: string, c: Connection): string;
}

/** What a function is invoked with when an arrow points at it. */
export interface TriggerSpec {
  /** TypeScript type of the event, from 'aws-lambda' unless `imports` is empty. */
  type: string;
  result?: string;
  /** Type names to import from 'aws-lambda'. */
  imports: string[];
  /** Key into the sample events, or a sample event itself. */
  sample: string | Record<string, unknown>;
  /** "messages from 'Orders'" */
  what: string;
  /** TypeScript expression a new handler returns, when the trigger expects a result. */
  ret?: string;
  pyReturn?: string;
}

export interface KindDefinition {
  /** 'aws.sqs.queue' */
  kind: string;
  title: string;
  /** Added to a logical ID when two names clash: 'Queue'. */
  suffix: string;
  /** Stateful resources hold data, so removing or replacing one needs confirmation. */
  stateful: boolean;
  /** draw.io shape names that mean this kind. Matched exactly, never by prefix. */
  shapes: ShapeMatcher[];
  settings: SettingsSchema;
  /** CloudFormation types this kind is imported from. */
  cfnTypes?: string[];
  /** The name used by aws-viz 0.0.x for this kind. */
  legacyType?: string;
  /** Shapes of this kind may be unnamed. */
  nameOptional?: boolean;
  /** This kind contains other shapes (VPC, stack, group). */
  container?: boolean;
  /** How a label becomes a logical ID, when the usual rule does not fit. */
  nameOf?(label: string): string;
  /** This kind creates no CloudFormation resource of its own. */
  virtual?: boolean;
  refSub?(r: Resource): string;
  arnSub?(r: Resource): string;
  /** For a resource marked `external`: what a reference to it is, as an Fn::Sub string. */
  externalRef?(external: string, r: Resource): string;
  /** For a resource marked `external` by name: its ARN, as an Fn::Sub string. */
  externalArn?(external: string, r: Resource): string;
  /** Fills in settings that depend on the rest of the diagram. */
  infer?(r: Resource, ctx: ModelContext): void;
  /** Checks that need the whole model. */
  validate?(r: Resource, ctx: ModelContext): void;
  emit?: { sam?(r: Resource, ctx: EmitContext): void };
  /** For container kinds: what the container itself creates, after its contents have been emitted. */
  emitContainer?: { sam?(c: Container, ctx: EmitContext): void };
  /** For container kinds: checks that need the whole model. */
  validateContainer?(c: Container, ctx: ModelContext): void;
  /** Set when functions can use this kind from code. */
  sdk?: SdkSpec;
  docs: { summary: string };
  since: string;
}

export interface VerbSpec {
  intent: Intent;
  doc: string;
}

export interface ConnectionRule {
  from: string;
  to: string;
  intent: Intent;
  /** Verbs accepted at the start of the label. */
  verbs?: Record<string, VerbSpec>;
  /** Other words accepted in the label. */
  words?: 'http-route' | 'ws-route' | 's3-events' | 'any';
  options: SettingsSchema;
  /** What `key=value` pairs that are not options mean. */
  filters?: 'event-pattern' | 'sns-filter';
  /** For the docs: what happens with no label, and what the arrow creates. */
  defaultDoc: string;
  creates: string;
  /** Computes intent, grants and diagnostics. Runs while the model is built. */
  resolve?(c: Connection, ctx: ModelContext): void;
  emit?: { sam?(c: Connection, ctx: EmitContext): void };
  /** Set on rules whose target is a function: what the function receives. */
  trigger?(c: Connection, ctx: ModelContext): TriggerSpec | undefined;
  since: string;
}

export interface ReviewRule {
  code: string;
  severity: 'error' | 'warning' | 'info';
  area: 'security' | 'reliability' | 'cost' | 'clarity';
  title: string;
  explain: string;
  check(ctx: ModelContext): void;
}

/** A plugin is a plain object with any of these. */
export interface Plugin {
  name: string;
  kinds?: KindDefinition[];
  rules?: ConnectionRule[];
  reviewRules?: ReviewRule[];
}

/** Settings every shape accepts. */
export const COMMON_SETTINGS: SettingsSchema = {
  logicalId: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9]*$', doc: 'The name used in the template. Fixes the identity of the shape.' },
  description: { type: 'string', doc: 'A description, written to the template where the resource supports one.' },
  external: { type: 'string', doc: 'ARN or name of a resource that already exists. aws-viz grants access to it but does not create it.', example: 'arn:aws:sqs:eu-west-1:111122223333:orders' },
  tags: { type: 'map', doc: 'Tags, written as tags.name=value.', example: 'tags.team=payments' },
  cost: { type: 'map', doc: 'Expected usage for cost estimates, written as cost.name=value.', example: 'cost.requests=2M/month' },
};

export function defineKind(k: KindDefinition): KindDefinition {
  return k;
}
export function defineConnection(r: ConnectionRule): ConnectionRule {
  return r;
}
export function definePlugin(p: Plugin): Plugin {
  return p;
}

const SHAPE_PREFIX = 'mxgraph.aws4.';
const short = (s: string) => (s.startsWith(SHAPE_PREFIX) ? s.slice(SHAPE_PREFIX.length) : s);

export class Catalog {
  private readonly _kinds = new Map<string, KindDefinition>();
  private readonly _rules = new Map<string, ConnectionRule>();
  private readonly _shapes = new Map<string, string>();
  private readonly _icons = new Map<string, string>();
  private readonly _groups = new Map<string, string>();
  readonly reviewRules: ReviewRule[] = [];
  readonly plugins: string[] = [];

  register(plugin: Plugin): this {
    this.plugins.push(plugin.name);
    for (const k of plugin.kinds ?? []) this.addKind(k);
    for (const r of plugin.rules ?? []) this.addRule(r);
    for (const r of plugin.reviewRules ?? []) this.reviewRules.push(r);
    return this;
  }

  addKind(k: KindDefinition): void {
    this._kinds.set(k.kind, { ...k, settings: { ...COMMON_SETTINGS, ...k.settings } });
    for (const s of k.shapes) {
      if (typeof s === 'string') this._shapes.set(short(s), k.kind);
      else if ('resIcon' in s) this._icons.set(short(s.resIcon), k.kind);
      else this._groups.set(short(s.grIcon), k.kind);
    }
  }

  addRule(r: ConnectionRule): void {
    this._rules.set(`${r.from}->${r.to}`, r);
  }

  kind(kind: string): KindDefinition | undefined {
    return this._kinds.get(kind);
  }
  get kinds(): KindDefinition[] {
    return [...this._kinds.values()].sort((a, b) => (a.kind < b.kind ? -1 : 1));
  }
  get rules(): ConnectionRule[] {
    return [...this._rules.values()];
  }
  rule(from: string, to: string): ConnectionRule | undefined {
    return this._rules.get(`${from}->${to}`);
  }
  rulesFrom(kind: string): ConnectionRule[] {
    return this.rules.filter((r) => r.from === kind);
  }
  rulesTo(kind: string): ConnectionRule[] {
    return this.rules.filter((r) => r.to === kind);
  }

  /** Finds the kind for a draw.io style, by exact shape name. */
  recognise(style: Record<string, string>): { kind?: string; awsShape?: string } {
    const shape = style['shape'] ?? '';
    const resIcon = style['resIcon'];
    const grIcon = style['grIcon'];
    if (grIcon !== undefined) {
      const kind = this._groups.get(short(grIcon));
      return kind ? { kind } : { awsShape: short(grIcon) };
    }
    if (resIcon !== undefined) {
      const kind = this._icons.get(short(resIcon));
      return kind ? { kind } : { awsShape: short(resIcon) };
    }
    if (shape.startsWith('mxgraph.aws')) {
      const kind = this._shapes.get(short(shape));
      return kind ? { kind } : { awsShape: short(shape) };
    }
    return {};
  }

  /** Every shape name aws-viz knows, for "did you mean" messages. */
  get shapeNames(): string[] {
    return [...this._shapes.keys(), ...this._icons.keys()].sort();
  }

  kindOfShapeName(name: string): string | undefined {
    return this._shapes.get(name) ?? this._icons.get(name);
  }
}
