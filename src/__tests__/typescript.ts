/** The few things the tests ask of the TypeScript compiler, through TypeScript 7's API. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { SourceFile } from 'typescript/ast';
import { ModuleKind, ModuleResolutionKind, ScriptTarget } from 'typescript/proto';
import { API } from 'typescript/sync';

let shared: API | undefined;
const api = (): API => (shared ??= new API({ cwd: process.cwd() }));

const OPTIONS = { strict: true, noEmit: true, types: [], skipLibCheck: true, target: ScriptTarget.ES2022, module: ModuleKind.CommonJS, moduleResolution: ModuleResolutionKind.Bundler };

/** Writes the files to a temporary folder and opens them as one program, with the strict settings of a generated project. */
function withProgram<T>(files: Record<string, string>, use: (program: ReturnType<typeof open>, dir: string) => T): T {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-types-')));
  try {
    const names = Object.entries(files).map(([name, text]) => {
      const full = path.join(dir, name);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text);
      return full;
    });
    return use(open(names), dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const open = (rootFiles: string[]) => api().createSnapshot({ createPrograms: [{ rootFiles, compilerOptions: OPTIONS }] }).getProjects()[0].program;

/** Type-checks the files. Returns the errors. */
export function typecheck(files: Record<string, string>): string[] {
  return withProgram(files, (program) => [...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics()].map((d) => `${d.fileName?.split(/[\\/]/).pop() ?? ''}: ${d.text}`));
}

/** Parses one file, with its syntax errors. */
export function parse(name: string, text: string): { file: SourceFile; errors: string[] } {
  return withProgram({ [name]: text }, (program, dir) => ({ file: program.getSourceFile(path.join(dir, name))!, errors: program.getSyntacticDiagnostics().map((d) => d.text) }));
}

/** Removes the types from one file, without checking them. */
export function transpile(text: string, module: 'commonjs' | 'esnext' = 'commonjs'): { code: string; errors: string[] } {
  const out = api().transpileModule(text, { reportDiagnostics: true, compilerOptions: { module: module === 'commonjs' ? ModuleKind.CommonJS : ModuleKind.ESNext, target: ScriptTarget.ES2022 } });
  return { code: out.outputText, errors: (out.diagnostics ?? []).map((d) => d.text) };
}
