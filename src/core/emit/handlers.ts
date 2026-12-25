import type { Config } from '../config';
import { createContext } from '../context';
import { Diagnostics } from '../diagnostics';
import { FUNCTION, languageOf } from '../kinds/aws/helpers';
import type { Catalog } from '../kinds/registry';
import { describeFunction } from '../languages/describe';
import type { FunctionDescription, HandlerOutput } from '../languages/types';
import { AppModel } from '../model';

export { generatedDir, SAMPLE_EVENTS } from '../languages/describe';
export type { HandlerOutput } from '../languages/types';

/** Works out every handler file for the model. Pure: returns contents, writes nothing. */
export function emitHandlers(model: AppModel, config: Config, catalog: Catalog): HandlerOutput {
  const ctx = createContext(model, config, catalog, new Diagnostics());
  const out: HandlerOutput = { generated: {}, scaffolds: {}, optional: [], dependencies: {}, devDependencies: {}, scripts: {} };
  const byLanguage = new Map<string, FunctionDescription[]>();
  for (const fn of model.resources.filter((r) => r.kind === FUNCTION)) {
    const language = languageOf(fn, ctx);
    if (!language) continue;
    const description = describeFunction(ctx, fn);
    language.emit(description, out, ctx);
    (byLanguage.get(language.name) ?? byLanguage.set(language.name, []).get(language.name)!).push(description);
  }
  for (const [name, functions] of byLanguage) catalog.language(name)!.finish?.(functions, out, ctx);
  return out;
}

/** Files `init` creates when they are missing. They are yours afterwards. */
export const PROJECT_FILES: Record<string, string> = {
  'tsconfig.json':
    JSON.stringify(
      {
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, esModuleInterop: true, resolveJsonModule: true, skipLibCheck: true, types: ['node'] },
        include: ['src'],
      },
      null,
      2,
    ) + '\n',
  '.gitignore': 'node_modules/\n.aws-sam/\ndist/\nbuild/\ncoverage/\n*.log\n.env\n__pycache__/\n',
};
