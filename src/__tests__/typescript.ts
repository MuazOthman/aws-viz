/** The few things the tests ask of the TypeScript compiler, through TypeScript 7's API. */
import type { SourceFile } from 'typescript/ast';
import { API } from 'typescript/sync';
import { createFileSystemWithLib } from 'typescript/fs';
import { ModuleKind, ModuleResolutionKind, ScriptTarget } from 'typescript/proto';

let shared: API | undefined;
const api = (): API => (shared ??= new API({ cwd: '/' }));

const OPTIONS = { strict: true, noEmit: true, types: [], skipLibCheck: true, target: ScriptTarget.ES2022, module: ModuleKind.CommonJS, moduleResolution: ModuleResolutionKind.Bundler };

function programOf(files: Record<string, string>) {
  const entries = Object.entries(files).map(([name, text]) => [`/virtual/${name}`, text] as const);
  const snapshot = api().createSnapshot({ fileSystem: createFileSystemWithLib(entries), createPrograms: [{ rootFiles: entries.map(([name]) => name), compilerOptions: OPTIONS }] });
  return snapshot.getProjects()[0].program;
}

/** Type-checks files held in memory with the strict settings of a generated project. Returns the errors. */
export function typecheck(files: Record<string, string>): string[] {
  const program = programOf(files);
  return [...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics()].map((d) => `${d.fileName?.split('/').pop() ?? ''}: ${d.text}`);
}

/** Parses one file held in memory, with its syntax errors. */
export function parse(name: string, text: string): { file: SourceFile; errors: string[] } {
  const program = programOf({ [name]: text });
  return { file: program.getSourceFile(`/virtual/${name}`)!, errors: program.getSyntacticDiagnostics().map((d) => d.text) };
}

/** Removes the types from one file, without checking them. */
export function transpile(text: string, module: 'commonjs' | 'esnext' = 'commonjs'): { code: string; errors: string[] } {
  const out = api().transpileModule(text, { reportDiagnostics: true, compilerOptions: { module: module === 'commonjs' ? ModuleKind.CommonJS : ModuleKind.ESNext, target: ScriptTarget.ES2022 } });
  return { code: out.outputText, errors: (out.diagnostics ?? []).map((d) => d.text) };
}
