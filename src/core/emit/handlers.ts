import type { Config } from '../config.js';
import { createContext } from '../context.js';
import { Diagnostics } from '../diagnostics.js';
import { FUNCTION, languageOf } from '../kinds/aws/helpers.js';
import type { Catalog } from '../kinds/registry.js';
import { describeFunction, generatedDir } from '../languages/describe.js';
import type { FunctionDescription, HandlerOutput } from '../languages/types.js';
import { managedModel } from '../managed.js';
import { AppModel } from '../model.js';

export { generatedDir, SAMPLE_EVENTS } from '../languages/describe.js';
export type { HandlerOutput } from '../languages/types.js';

/** Works out every handler file for the model, except for the functions in `skip` (logical IDs). Pure: returns contents, writes nothing. */
export function emitHandlers(whole: AppModel, config: Config, catalog: Catalog, skip: string[] = []): HandlerOutput {
  const model = managedModel(whole);
  const ctx = createContext(model, config, catalog, new Diagnostics());
  const out: HandlerOutput = { generated: {}, scaffolds: {}, optional: [], dependencies: {}, devDependencies: {}, scripts: {} };
  const byLanguage = new Map<string, FunctionDescription[]>();
  for (const fn of model.resources.filter((r) => r.kind === FUNCTION)) {
    const language = languageOf(fn, ctx);
    if (!language || skip.includes(fn.logicalId)) continue;
    const description = describeFunction(ctx, fn);
    language.emit(description, out, ctx);
    (byLanguage.get(language.name) ?? byLanguage.set(language.name, []).get(language.name)!).push(description);
  }
  for (const [name, functions] of byLanguage) catalog.language(name)!.finish?.(functions, out, ctx);
  return out;
}

/** Files `init` creates when they are missing. They are yours afterwards. */
export function projectFiles(config: Config): { 'tsconfig.json': string; '.gitignore': string } {
  // `src` covers the handlers and the code generated beside them, unless the config puts them elsewhere.
  const directory = config.handlers.directory;
  const include = /^(\.\/)?src(\/|$)/.test(directory) && !/^(\.\/)?src$/.test(directory) ? ['src'] : [directory || '.', generatedDir(config)];
  return {
    'tsconfig.json': JSON.stringify(
      {
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, esModuleInterop: true, resolveJsonModule: true, skipLibCheck: true, types: ['node'] },
        include,
      },
      null,
      2,
    ) + '\n',
    '.gitignore': 'node_modules/\n.aws-sam/\ndist/\nbuild/\ncoverage/\n*.log\n.env\n__pycache__/\n',
  };
}
