/**
 * What a service or an arrow can say about itself beyond how it is created: what it costs, how it
 * behaves in a simulation, which numbers it has in CloudWatch, and how it is read back from
 * infrastructure that already exists.
 *
 * Every hook is optional and pure. One that throws, or answers with something that can't be used, never
 * stops the command: the part it was asked for is left out, and the output says so.
 */
import type { UsageSpec } from '../cost/usage.js';
import type { RegionPrices } from '../cost/prices.js';
import type { Health, MetricUnit } from '../live/metrics.js';
import type { Connection, Resource } from '../model.js';
import type { Delivery, Outcome } from '../simulate/walk.js';

// ---------------------------------------------------------------------------------------------
// Cost

export interface CostHookContext {
  /** The region of the estimate. */
  region: string;
  /** Prices that ship with aws-viz, for a service that is charged like a built-in one. */
  prices: RegionPrices;
  hoursPerMonth: number;
  resource(id: string): Resource;
  incoming(r: Resource): Connection[];
  outgoing(r: Resource): Connection[];
}

export interface KindCostResult {
  /**
   * US dollars a month. `use(name)` gives the usage with that name; the function is called for low, medium
   * and high usage. Which usage it reads decides whether the row is one number or a range.
   */
  usd(use: (name: string) => number): number;
  /** Prices and rules used, one sentence each. Where the usage came from is added by the estimate. */
  assumptions?: string[];
  /** What the number leaves out. */
  excluded?: string[];
}

export interface KindCost {
  /** Names people can write as `cost.<name>` on the shape. */
  usage: UsageSpec[];
  /** Where the prices come from and when they were read. Shown on every row, because aws-viz has not checked them. */
  priceSource: string;
  /** Returns a sentence instead when it has no price, for example in this region. */
  estimate(r: Resource, ctx: CostHookContext): KindCostResult | string;
}

/** Usage carried along an arrow: `metric` of the target is `times` × `from` of the source. */
export interface CostFeed {
  /** Usage name of the target. */
  metric: string;
  /** Usage name of the source: 'requests' for a function. */
  from: string;
  /** How many at the target for each one at the source. 0.1 for full batches of ten. Default 1. */
  times?: number;
  /** "one search per invocation of 'Find'". A default is written when it is left out. */
  how?: string;
}

export interface RuleCost {
  feeds(c: Connection, from: Resource, to: Resource): CostFeed[];
}

// ---------------------------------------------------------------------------------------------
// Simulation

export interface CapacityCheck {
  /** "Searches against the account limit" */
  what: string;
  value: number;
  /** 'requests/second'. The unit 'seconds' marks a check that does not grow with traffic. */
  unit: string;
  /** Null when there is no practical limit. */
  limit: number | null;
  /** The page or setting the limit comes from. */
  source: string;
  /** True when the limit comes from a setting of the shape instead of AWS's defaults. */
  fromDiagram?: boolean;
  /** True when the limit differs between regions or accounts. */
  varies?: boolean;
  detail?: string;
}

export interface KindSimulation {
  /** Compares the load that reaches the resource with its limits. */
  capacity?(r: Resource, load: { perSecond: number }): CapacityCheck[];
  /** What is kept while the resource is unavailable, as one sentence. */
  whileUnavailable?(r: Resource): string;
}

export interface ArrowOutcome {
  /** Default 'delivered'. */
  outcome?: Outcome;
  /** Why, in one sentence. */
  reason: string;
  /** Set when the outcome is a guess, for example because code decides the content of the event. */
  assumed?: boolean;
  /** What the target receives, when that differs from what arrived at the source. */
  event?: Record<string, unknown>;
  /** True when nothing follows from this arrow, such as a function reading something. */
  ends?: boolean;
}

export interface RuleSimulation {
  /** Decides whether an event passes this arrow. `event` is undefined when code decides its content. */
  follow?(c: Connection, event: Record<string, unknown> | undefined, from: Resource, to: Resource): ArrowOutcome;
  /** How AWS delivers along this arrow. */
  delivery?(c: Connection, from: Resource, to: Resource): Delivery;
  /** For the capacity check: events at the target for each one at the source (default 1), and how many reach a function in one invocation. */
  load?(c: Connection, from: Resource, to: Resource): { events?: number; batch?: number };
  /** What happens to what is on its way when the target fails. `source` names the documentation. */
  failure?(c: Connection, from: Resource, to: Resource): { retries: string; saved: string; lost: string; source: string };
}

// ---------------------------------------------------------------------------------------------
// Live metrics

export interface LiveMetricSpec {
  /** Short name in lowercase letters, digits and underscores. Unique for the resource. */
  key: string;
  label: string;
  /** 'AWS/Location' */
  namespace: string;
  metricName: string;
  dimensions: Record<string, string>;
  stat: 'Sum' | 'Average' | 'Maximum' | `p${number}`;
  unit: MetricUnit;
  /**
   * Set on a metric that counts failures: the key of the metric with the total, or `true` when there is
   * none. Any failure is then a warning, and more than the allowed share an error, as for built-in services.
   */
  failureOf?: string | true;
}

export interface KindLive {
  /** `physicalId` is what CloudFormation calls the deployed resource; `idOf` gives that of a helper resource. */
  metrics(r: Resource, physicalId: string, idOf: (logicalId: string) => string | undefined): LiveMetricSpec[];
  /** Decides the health when `failureOf` is not enough. Only called when there are numbers. */
  judge?(values: Record<string, number>, r: Resource): { health: Health; headline?: string; reasons?: string[] };
}

// ---------------------------------------------------------------------------------------------
// Import

/** A resource of a template, or of Terraform state once it has been rewritten as one. */
export interface ImportSource {
  id: string;
  /** CloudFormation type. */
  type: string;
  properties: Record<string, unknown>;
}

/** A managed resource in Terraform state. Values marked sensitive have been removed. */
export interface TerraformStateResource {
  /** The logical ID aws-viz gives it. */
  id: string;
  address: string;
  type: string;
  attributes: Record<string, unknown>;
}

export interface TerraformImportContext {
  /** A value with the ARNs, and otherwise the name or ID, of known resources of these types turned into a reference. */
  ref(value: unknown, ...types: string[]): unknown;
  /** The logical ID of the resource of one of these types with this name, ID, URL or ARN. */
  idOf(value: unknown, ...types: string[]): string | undefined;
  /** The tags, without those that look like secrets. */
  tags(): Record<string, unknown> | undefined;
  /** Says that something was left out. */
  note(message: string): void;
}

export interface TerraformImport {
  /** True for a resource that only configures another one and is never a shape. */
  helper?: boolean;
  /** The attribute with the ARN, when it is not `arn`: 'index_arn'. */
  arn?: string;
  /** Attributes that others refer to it by, besides `id` and `name`. */
  names?: string[];
  /**
   * The CloudFormation resource it stands for; or, for a helper, the logical ID of the resource it belongs
   * to; or undefined to have it drawn as a plain box.
   */
  read(r: TerraformStateResource, ctx: TerraformImportContext): { type: string; properties: Record<string, unknown> } | { partOf: string } | undefined;
}

export interface KindImport {
  /** Settings to write on the shape. Leave out what is the default. Values that are not plain are reported and left out. */
  settings?(r: ImportSource): Record<string, unknown>;
  /** Terraform resource types that this kind is made of, by type: `{ aws_location_place_index: … }`. */
  terraform?: Record<string, TerraformImport>;
}

export interface ImportedArrow {
  /** Logical IDs of the resources at each end. */
  from: string;
  to: string;
  /** The label, as it is written in a diagram. */
  label?: string;
  /** What shows that the arrow is there: "stream mapping 'Mapping1'". */
  because: string;
  /** The resource that shows it. It is then part of the arrow and not drawn as a box. */
  evidence: string;
}

export interface RuleImport {
  /** Finds arrows of this rule. `refs` lists the logical IDs a value refers to. Permissions of functions are found without this. */
  arrows(resources: ImportSource[], refs: (value: unknown) => string[]): ImportedArrow[];
}

/** The message of whatever a hook threw. */
export function hookError(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 300);
}
