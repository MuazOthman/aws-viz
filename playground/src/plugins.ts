/**
 * Plugins in the playground: those put in when the page was built (`build.mjs --plugin`), and files the
 * person chooses. A chosen file runs in this page as a module with a blob: address, which the page's policy
 * allows for this purpose. It can still make no connection: connect-src 'none' holds for it too.
 */
import * as engine from 'aws-viz-engine';
import type { Plugin } from 'aws-viz-engine';

/** The name plugins import aws-viz by. In the page it means the engine that is already loaded. */
const PACKAGE = '@muazothman/aws-viz';

export function checkPlugin(value: unknown, file: string): Plugin {
  const seen = (value as { default?: unknown } | undefined)?.default ?? value;
  const plugin = seen as Partial<Plugin> | undefined;
  if (typeof plugin !== 'object' || plugin === null || typeof plugin.name !== 'string') throw new Error(`${file} does not export a plugin.`);
  // Registering it once finds a clash with a built-in kind now, not when a diagram is opened.
  engine.defaultCatalog([plugin as Plugin]);
  return plugin as Plugin;
}

function requireInPage(name: string): unknown {
  if (name === PACKAGE) return engine;
  throw new Error(`it needs '${name}', which is not in the page. Bundle the plugin into one file, or build a playground with it (node playground/build.mjs --plugin <file>)`);
}

/** Runs the text of one plugin file: an ES module, or a CommonJS file as npm packages have. */
export async function loadPluginText(text: string, file: string): Promise<Plugin> {
  const isModule = /^\s*(export\s+(default|const|\{)|import\s+[\w{*'"])/m.test(text);
  const engineUrl = new URL('./aws-viz.js', document.baseURI).href;
  const code = isModule
    ? text.replace(/(from\s*|import\s*)(['"])@muazothman\/aws-viz\2/g, (_all, before: string) => `${before}${JSON.stringify(engineUrl)}`)
    : `export default function (module, exports, require) {\n${text}\n}`;
  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  try {
    const loaded = (await import(url)) as { default?: unknown };
    if (isModule) return checkPlugin(loaded.default, file);
    const module = { exports: {} as unknown };
    (loaded.default as (m: typeof module, e: unknown, r: typeof requireInPage) => void)(module, module.exports, requireInPage);
    return checkPlugin(module.exports, file);
  } finally {
    URL.revokeObjectURL(url);
  }
}
