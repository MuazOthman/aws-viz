/**
 * What aws-viz needs to know about a programming language to write Lambda functions in it.
 * TypeScript and Python are defined this way too; a plugin adds others with `languages`.
 */
import type { Config, RuntimeDates } from '../config.js';
import type { Compiled } from '../contracts/schema.js';
import type { ModelContext, SdkSpec, TriggerSpec } from '../kinds/registry.js';
import type { Connection, Resource } from '../model.js';

export interface HandlerOutput {
  /** Rewritten on every run; marked "do not edit". */
  generated: Record<string, string>;
  /** Created once and then yours. */
  scaffolds: Record<string, string>;
  /** Paths in `scaffolds` that are offered once: deleting one is respected. Others are recreated, because the build needs them. */
  optional: string[];
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
}

/** Something that invokes a function. */
export interface FunctionTrigger extends TriggerSpec {
  connection: Connection;
  from: Resource;
}

/** Something a function uses from code. */
export interface FunctionTarget {
  c: Connection;
  r: Resource;
  /** Environment variable set by every output: 'OrdersQueueUrl'. */
  envName: string;
  /** The same in camel case: 'ordersQueueUrl'. */
  prop: string;
  /** How TypeScript and Python reach it, and `languages` for others. Absent for WebSocket APIs. */
  sdk?: SdkSpec;
}

/**
 * One function, described without reference to any language. The labels of `fn`, of what triggers it and of what it
 * uses, and `what` of a trigger, are safe to paste into a comment or a docstring. They are not safe in a string literal.
 */
export interface FunctionDescription {
  fn: Resource;
  /** Folder of the function, relative to the project. */
  dir: string;
  triggers: FunctionTrigger[];
  targets: FunctionTarget[];
  /** WebSocket APIs the function sends to. Their `envName` holds the management endpoint. */
  sockets: FunctionTarget[];
  /** A sample of the first trigger's event. */
  sampleEvent: unknown;
}

/** Where a function's code is, for each way of packaging it. */
export interface CodeArtifact {
  /** For the SAM template: `sam build` compiles what is in `codeUri`, a path relative to the project folder. */
  sam: { codeUri: string; handler: string; metadata?: Record<string, unknown> };
  /**
   * For outputs that don't build code. Either a TypeScript entry point, which CDK bundles itself, or a
   * folder or archive that is uploaded as it is. A compiled language names its build result here, and
   * the person builds it before deploying.
   */
  code: { entry: string; export: string } | { folder: string; handler: string };
}

/** A JSON Schema that a function sends or receives. */
export interface FunctionContract {
  /** Path of the schema file. */
  path: string;
  /** Type name, unique in the project. */
  name: string;
  schema: Record<string, unknown>;
  compiled: Compiled;
}

export interface LanguageDefinition {
  /** The value of `handlers.language` in the config: 'java'. Lower-case letters, digits and hyphens. */
  name: string;
  title: string;
  /**
   * True for Lambda runtimes this language runs on. When several languages accept a runtime
   * (`provided.al2023`), the one in `handlers.language` wins, then the one registered first.
   */
  matches(runtime: string): boolean;
  /** Used when `handlers.language` is this language and nothing sets a runtime. */
  defaultRuntime: string;
  /**
   * Runtime → when it loses support and when new functions are blocked. A single date (YYYY-MM-DD) means
   * that both happen on that day.
   */
  endOfLife?: Record<string, string | RuntimeDates>;
  /** `lambda.RuntimeFamily` in CDK. Default: OTHER. */
  cdkRuntimeFamily?: 'NODEJS' | 'JAVA' | 'PYTHON' | 'DOTNET_CORE' | 'GO' | 'RUBY' | 'OTHER';
  /** The project uses npm: package.json and tsconfig.json are written, with the dependencies in the output. */
  npm?: boolean;
  /** Lines for a new .gitignore, such as 'target/'. */
  gitignore?: string[];
  artifact(fn: Resource, config: Config): CodeArtifact;
  /** Writes the files of one function into `out`. */
  emit(f: FunctionDescription, out: HandlerOutput, ctx: ModelContext): void;
  /** Writes files shared by all functions of this language. Called once, after `emit`, when there is at least one. */
  finish?(functions: FunctionDescription[], out: HandlerOutput, ctx: ModelContext): void;
  /** Files with the types of the events a function sends or receives. They are rewritten on every run. */
  contracts?(fn: Resource, contracts: FunctionContract[], taken: ReadonlySet<string>, ctx: { config: Config }): Record<string, string>;
  /**
   * For the packaging script of the Terraform output. When the file `detect` is in a function's folder,
   * `script` runs with $dir (the folder, ending in /) and $name set, and leaves the unpacked code in dist/$name.
   */
  package?: { detect: string; doc: string; script: string };
}

export function defineLanguage(l: LanguageDefinition): LanguageDefinition {
  return l;
}
