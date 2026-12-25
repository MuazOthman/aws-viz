export interface FlagSpec {
  type: 'boolean' | 'string';
  multiple?: boolean;
  short?: string;
  doc: string;
  /** Shown in help as `--flag <value>`. */
  value?: string;
}

export interface CommandContext {
  /** The project folder. */
  cwd: string;
  args: string[];
  flags: Record<string, string | boolean | string[] | undefined>;
  out(text: string): void;
  err(text: string): void;
  color: boolean;
  /** Asks a yes/no question. Resolves false when there is no terminal to ask on. */
  confirm(question: string): Promise<boolean>;
  interactive: boolean;
  env: NodeJS.ProcessEnv;
}

export interface Command {
  name: string;
  summary: string;
  usage: string;
  flags: Record<string, FlagSpec>;
  run(ctx: CommandContext): Promise<number> | number;
  /** Longer help text. */
  help?: string;
}

/** Exit codes shared by every command. */
export const EXIT = { ok: 0, problems: 1, pending: 2, conflicts: 3, internal: 4 } as const;

export const list = (v: string | boolean | string[] | undefined): string[] => (Array.isArray(v) ? v : typeof v === 'string' ? [v] : []).flatMap((x) => x.split(',')).map((x) => x.trim()).filter(Boolean);
