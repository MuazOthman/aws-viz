/**
 * What aws-viz needs to know about an infrastructure-as-code framework to write a project for it.
 * SAM, CDK and Terraform are defined this way too; a plugin adds others with `targets`.
 */
import type { Blueprint } from '../emit/cdk/blueprint.js';
import type { Template } from '../emit/template.js';
import type { ModelContext } from '../kinds/registry.js';
import type { CodeArtifact, LanguageDefinition } from '../languages/types.js';
import type { Connection, Resource } from '../model.js';

/** What a target can look at. A target only reads; it returns file contents and writes nothing. */
export interface TargetContext extends ModelContext {
  /**
   * The finished SAM template, as data. Every service describes itself here, so a target that can hold
   * raw CloudFormation resources supports every service, including those added by plugins.
   */
  template: Template;
  /** Logical ID in the template → Resource.id of the shape it belongs to. */
  owners: Record<string, string>;
  /**
   * The nine original kinds and their arrows with nothing left to the SAM transform: roles, permissions,
   * triggers and environment variables spelled out. Other services are reported as AVZ413, unless they
   * have an `emit` entry with the name of this target.
   *
   * A target that can hold raw CloudFormation passes `cloudFormation: true`. Every service is then
   * included: its permissions and variables with the functions, its resources in `cloudFormation`. What
   * only the SAM transform understands is reported.
   */
  blueprint(options?: { cloudFormation?: boolean }): Blueprint;
  runtimeOf(fn: Resource): string;
  /** Undefined when no registered language runs on the function's runtime. */
  languageOf(fn: Resource): LanguageDefinition | undefined;
  /** Where the code of a function is. */
  artifactOf(fn: Resource): CodeArtifact;
  /** Reads a file of the project. */
  read(path: string): string | undefined;
  /** The `httpApi` this target returned last time, from the lock file. */
  httpApi?: 'routes' | 'openapi';
  /** Reports a part of the diagram this target leaves out (AVZ413). Nothing may be left out silently. */
  unsupported(message: string, on: Array<Resource | Connection>, hint?: string): void;
}

export interface TargetOutput {
  /** Rewritten on every run; mark them "do not edit". */
  generated?: Record<string, string>;
  /** Created once and then the person's own. */
  scaffolds?: Record<string, string>;
  /** Added to package.json when the project has one (see `npm`). Existing entries are never changed. */
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  /**
   * How the HTTP API is described, for a target where that is a choice: separate routes, or one OpenAPI document.
   * Kept in the lock file, because CloudFormation creates the API again, under another address, when it changes.
   */
  httpApi?: 'routes' | 'openapi';
  /** What of the diagram is not in this output, so that nobody is stopped by a problem with it: a shape, or one arrow of it. */
  unsupported?: Array<{ resourceId: string; connectionId?: string }>;
}

export interface TargetDefinition {
  /** The value of `target` in the config: 'pulumi'. Lower-case letters, digits and hyphens. */
  name: string;
  title: string;
  /** The project uses npm even when no function does, so package.json is written. */
  npm?: boolean;
  /** Stack boxes in the diagram become separate stacks. Without this they are reported as unused. */
  stacks?: boolean;
  /**
   * Values that differ by environment work: the target writes the `Mappings` of `ctx.template` and the lookups in
   * it. A blueprint has only the common values, so without this such values are an error (AVZ214).
   */
  environments?: boolean;
  /**
   * The output is made from a plain `blueprint()`: services without an `emit` entry for this target, and boxes such
   * as a VPC, are left out of it (and reported as AVZ413). A plan then never stops because of what would happen to them.
   */
  partial?: boolean;
  /** Only for SAM: the template on disk is merged with the wanted one, keeping hand edits. */
  mergesTemplate?: boolean;
  /** The command that deploys the project, shown by `aws-viz deploy`, which itself runs SAM only. */
  deploy?: string;
  emit(ctx: TargetContext): TargetOutput;
}

export function defineTarget(t: TargetDefinition): TargetDefinition {
  return t;
}
