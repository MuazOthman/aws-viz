#!/usr/bin/env node
/**
 * Builds the playground into playground/dist (or --out <folder>):
 *
 *   aws-viz.js          the engine (src/browser.ts) as one browser module
 *   app.js, style.css   the page
 *   index.html
 *   examples/           the diagrams of "Sample Files/", each also as a module the page can load
 *   docs/               the documentation site (site/build.mjs), unless --no-docs
 *
 * The build FAILS when the engine or the page needs a Node.js built-in module or global. That failure
 * is the check that everything reachable from src/browser.ts is pure.
 *
 * Plugins given with --plugin (a file or an installed package, repeatable) become part of app.js and are
 * loaded in every visit. They must run in a browser, like the engine. The public playground has none.
 *
 * Usage: node playground/build.mjs [--out <folder>] [--plugin <file or package>]... [--no-docs] [--quiet]
 */
import { builtinModules } from 'node:module';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');
const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

/**
 * The policy of the playground page.
 *
 *   default-src 'none'          nothing is allowed unless a line below allows it
 *   script-src 'self' blob:     the page's two scripts and the example modules; no inline script, no eval.
 *                               blob: is for a plugin file the person chooses; only script that already runs can
 *                               make such an address, so text from a diagram can't
 *   style-src 'self'            one style sheet; no inline style
 *   img-src 'self' data: blob:  the diagram is shown as an <img> with a blob: address; data: is the empty icon
 *   connect-src 'none'          no fetch, XMLHttpRequest, WebSocket, EventSource or sendBeacon, to any address
 *   frame-src 'none'            no frames, so no embedded editor from another site
 *   form-action 'none'          no form can be submitted
 *   base-uri 'none'             no <base> can redirect relative addresses
 *
 * Because of connect-src 'none', an example is loaded as a module of this site (script-src 'self') when it
 * is chosen: a GET of a static file, which carries nothing from the page.
 */
export const CSP = "default-src 'none'; script-src 'self' blob:; style-src 'self'; img-src 'self' data: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

/** Browsers the bundles are written for. */
const TARGET = ['es2020'];

/** Size budget for aws-viz.js, minified and not compressed. The test in src/__tests__/browser.spec.ts enforces it. */
export const ENGINE_BUDGET_BYTES = 900 * 1024;

const NODE_GLOBALS = ['process', 'Buffer', 'global', '__dirname', '__filename', 'setImmediate', 'clearImmediate'];
const MARK = '__AVZ_NODE_GLOBAL_';

/**
 * Places where a dependency asks `typeof X` about a Node.js global before using it, and so works
 * without it. Each one was read and is listed here; anything else fails the build.
 *
 * fast-xml-parser: `typeof Buffer !== 'undefined' && Buffer.isBuffer(data)`, to accept a Buffer as input.
 */
const ALLOWED_FEATURE_TESTS = [{ global: 'Buffer', file: 'node_modules/fast-xml-parser/src/xmlparser/XMLParser.js', uses: 2 }];

const BUILTINS = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const isBuiltin = (id) => BUILTINS.has(id) || id.startsWith('node:') || BUILTINS.has(id.split('/')[0]);

export class PurityError extends Error {}

/** Refuses Node.js built-in modules, and says which file asked for one. */
function noNodeBuiltins(found) {
  return {
    name: 'no-node-builtins',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (!isBuiltin(args.path)) return undefined;
        const importer = path.relative(ROOT, args.importer).split(path.sep).join('/');
        found.push({ module: args.path, importer });
        return { errors: [{ text: `Node.js built-in "${args.path}" is imported by ${importer}. Code reachable from src/browser.ts must be pure.` }] };
      });
    },
  };
}

/** The source file a position in an unminified esbuild bundle came from (esbuild writes `// path` before each file). */
function sourceAt(text, index) {
  const before = text.slice(0, index);
  const all = [...before.matchAll(/^\/\/ (\S[^\n]*\.(?:ts|tsx|js|mjs|cjs|json))$/gm)];
  const last = all[all.length - 1];
  // pnpm keeps packages in node_modules/.pnpm/<name>@<version>/node_modules/<name>.
  return last ? last[1].replace(/^.*node_modules\/\.pnpm\/[^/]+\/node_modules\//, 'node_modules/') : '(unknown file)';
}

/**
 * Finds references to Node.js globals in code (not in strings: the engine generates handler code that
 * mentions `process.env`). It works by bundling with each global renamed to a marker: esbuild only
 * renames real references to the global.
 */
function checkGlobals(text) {
  const problems = [];
  const tests = [];
  const pattern = new RegExp(`${MARK}(\\w+)`, 'g');
  const byPlace = new Map();
  for (const m of text.matchAll(pattern)) {
    const file = sourceAt(text, m.index);
    const key = `${m[1]}\u0000${file}`;
    const guarded = /typeof\s+$/.test(text.slice(Math.max(0, m.index - 12), m.index));
    const entry = byPlace.get(key) ?? { global: m[1], file, uses: 0, tests: 0, line: text.slice(text.lastIndexOf('\n', m.index) + 1, text.indexOf('\n', m.index)).trim().split(MARK).join('') };
    entry.uses++;
    if (guarded) entry.tests++;
    byPlace.set(key, entry);
  }
  for (const entry of byPlace.values()) {
    const allowed = ALLOWED_FEATURE_TESTS.find((a) => a.global === entry.global && a.file === entry.file);
    if (allowed && entry.tests > 0 && entry.uses <= allowed.uses) tests.push(entry);
    else problems.push(`Node.js global "${entry.global}" is used in ${entry.file}: ${entry.line.slice(0, 200)}`);
  }
  return { problems, tests };
}

/**
 * Bundles one entry point for the browser and checks that the result is pure.
 * `externals` maps an import name to the path the browser loads instead.
 */
export async function bundle({ entry, outfile, externals = {}, forbidInputs = [], extraPlugins = [] }) {
  const found = [];
  const base = {
    absWorkingDir: ROOT,
    entryPoints: [entry],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: TARGET,
    legalComments: 'none',
    charset: 'utf8',
    logLevel: 'silent',
    metafile: true,
    write: false,
    tsconfigRaw: '{}',
    plugins: [
      noNodeBuiltins(found),
      ...extraPlugins,
      {
        name: 'externals',
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => (args.path in externals ? { path: externals[args.path], external: true } : undefined));
        },
      },
    ],
  };

  // Pass 1, not minified: every reference to a Node.js global becomes a marker we can look for.
  let check;
  try {
    check = await esbuild.build({ ...base, minify: false, define: Object.fromEntries(NODE_GLOBALS.map((g) => [g, `${MARK}${g}`])) });
  } catch (e) {
    throw new PurityError(`${entry} does not build for the browser:\n${(e.errors ?? []).map((x) => `  ${x.location ? `${x.location.file}:${x.location.line}: ` : ''}${x.text}`).join('\n') || e.message}`);
  }
  const checkText = check.outputFiles[0].text;
  const problems = [];
  const globals = checkGlobals(checkText);
  problems.push(...globals.problems);
  // esbuild's wrapper of a CommonJS file is itself called __require; it asks for nothing at run time.
  if (/\b__require\b/.test(checkText.replace(/=> function __require\(\)/g, '')) || checkText.includes('Dynamic require of')) problems.push('The bundle calls require() at run time, which a browser does not have.');
  const inputs = Object.keys(check.metafile.inputs);
  for (const input of inputs) {
    const hit = forbidInputs.find((f) => input === f || input.startsWith(`${f}/`));
    if (hit) problems.push(`${input} is part of the bundle. Nothing under ${hit} may be reachable from ${entry}.`);
  }
  const allowedExternal = new Set(Object.values(externals));
  for (const output of Object.values(check.metafile.outputs)) {
    for (const imported of output.imports) {
      if (!allowedExternal.has(imported.path)) problems.push(`The bundle imports "${imported.path}" at run time.`);
    }
  }
  if (problems.length > 0) throw new PurityError(`${entry} is not pure:\n${problems.map((p) => `  ${p}`).join('\n')}`);

  // Pass 2: the file that is shipped.
  const result = await esbuild.build({ ...base, minify: true });
  const code = result.outputFiles[0].contents;
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  fs.writeFileSync(outfile, code);
  return { outfile, bytes: code.length, gzipBytes: zlib.gzipSync(code, { level: 9 }).length, inputs, featureTests: globals.tests };
}

/** The engine as one browser module. */
export function bundleEngine(outfile) {
  return bundle({ entry: 'src/browser.ts', outfile, forbidInputs: ['src/node', 'src/cli', 'src/mcp', 'src/legacy.ts', 'src/index.ts', 'src/testing.ts'] });
}

/**
 * Gives the page the module 'aws-viz-plugins', with the plugins of the build, and gives those plugins the
 * page's own engine when they import aws-viz.
 */
function pagePlugins(wanted, engineFile) {
  const fromHere = createRequire(path.join(process.cwd(), 'package.json'));
  const files = wanted.map((name) => {
    const local = path.resolve(process.cwd(), name);
    try {
      return { name, file: fromHere.resolve(fs.existsSync(local) ? local : name) };
    } catch (e) {
      throw new Error(`The plugin '${name}' was not found: ${e.message.split('\n')[0]}`);
    }
  });
  return {
    name: 'page-plugins',
    setup(build) {
      build.onResolve({ filter: /^aws-viz-plugins$/ }, (args) => ({ path: args.path, namespace: 'page-plugins' }));
      build.onLoad({ filter: /.*/, namespace: 'page-plugins' }, () => ({
        resolveDir: ROOT,
        contents: `${files.map((f, i) => `import * as p${i} from ${JSON.stringify(f.file)};`).join('\n')}\nexport default [${files.map((f, i) => `{ file: ${JSON.stringify(f.name)}, plugin: p${i} }`).join(', ')}];\n`,
      }));
      build.onResolve({ filter: /^@muazothman\/aws-viz$/ }, () => ({ path: 'engine', namespace: 'page-engine' }));
      build.onLoad({ filter: /.*/, namespace: 'page-engine' }, () => ({ resolveDir: ROOT, contents: `export * from ${JSON.stringify(engineFile)};` }));
    },
  };
}

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const DIAGRAM_FILE = /\.(drawio|dio|xml|svg)$/i;

function listSamples() {
  const out = [];
  const add = (folder, prefix) => {
    const dir = path.join(ROOT, 'Sample Files', folder);
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir).sort(compare)) {
      const full = path.join(dir, name);
      if (!fs.statSync(full).isFile() || !DIAGRAM_FILE.test(name)) continue;
      const file = `${prefix}${name}`.replace(/[^A-Za-z0-9._-]+/g, '-');
      const words = name.replace(DIAGRAM_FILE, '').replace(/[-_]+/g, ' ').trim();
      out.push({ full, file, title: `${folder ? `${folder[0].toUpperCase()}${folder.slice(1)}: ` : ''}${words[0].toUpperCase()}${words.slice(1)}${/\.xml$/i.test(name) ? ' (.xml)' : ''}` });
    }
  };
  add('', '');
  add('services', 'services-');
  return out;
}

/** Runs the playground's own analysis in Node.js, to describe each example from its model. */
async function loadAnalyse() {
  const result = await esbuild.build({
    absWorkingDir: ROOT,
    entryPoints: ['playground/src/analyse.ts'],
    bundle: true,
    platform: 'neutral',
    mainFields: ['browser', 'module', 'main'],
    format: 'esm',
    write: false,
    logLevel: 'silent',
    tsconfigRaw: '{}',
    alias: { 'aws-viz-engine': path.join(ROOT, 'src/browser.ts') },
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString('base64')}`);
}

async function buildExamples(outDir) {
  const { analyse, describeModel } = await loadAnalyse();
  const dir = path.join(outDir, 'examples');
  fs.mkdirSync(dir, { recursive: true });
  const index = [];
  for (const sample of listSamples()) {
    const text = fs.readFileSync(sample.full, 'utf8');
    let description;
    try {
      description = describeModel(analyse({ name: sample.file, text }));
    } catch (e) {
      throw new Error(`The example ${sample.full} could not be planned: ${e.message}`);
    }
    fs.writeFileSync(path.join(dir, sample.file), text);
    // U+2028 and U+2029 are escaped so the text is valid in every JavaScript parser.
    const literal = JSON.stringify(text).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    fs.writeFileSync(path.join(dir, `${sample.file}.js`), `export default ${literal};\n`);
    index.push({ file: sample.file, title: sample.title, description, module: `./examples/${sample.file}.js` });
  }
  fs.writeFileSync(path.join(dir, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'index.js'), `export default ${JSON.stringify(index, null, 2)};\n`);
  return index;
}

/** Builds the whole site into `outDir`. */
export async function build({ outDir = path.join(here, 'dist'), docs = true, clean = false, plugins = [] } = {}) {
  outDir = path.resolve(outDir);
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0) {
    if (!clean) throw new Error(`${outDir} is not empty. Pass --clean to replace its contents.`);
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  fs.mkdirSync(outDir, { recursive: true });

  const engine = await bundleEngine(path.join(outDir, 'aws-viz.js'));
  const app = await bundle({
    entry: 'playground/src/app.ts',
    outfile: path.join(outDir, 'app.js'),
    externals: { 'aws-viz-engine': './aws-viz.js', './aws-viz.js': './aws-viz.js', 'aws-viz-examples': './examples/index.js' },
    forbidInputs: ['src'],
    extraPlugins: [pagePlugins(plugins, './aws-viz.js')],
  });
  const examples = await buildExamples(outDir);

  const html = fs.readFileSync(path.join(here, 'src/index.html'), 'utf8');
  if (!html.includes('__CSP__')) throw new Error('playground/src/index.html has no __CSP__ placeholder.');
  fs.writeFileSync(path.join(outDir, 'index.html'), html.replace('__CSP__', CSP));
  fs.copyFileSync(path.join(here, 'src/style.css'), path.join(outDir, 'style.css'));

  let pages;
  if (docs) {
    const site = await import(pathToFileURL(path.join(ROOT, 'site/build.mjs')).href);
    pages = site.buildDocs({ outDir: path.join(outDir, 'docs') });
  }
  return { outDir, engine, app, examples, plugins, docs: pages };
}

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;

async function main(argv) {
  const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const out = value('--out');
  const plugins = argv.flatMap((a, i) => (a === '--plugin' ? [argv[i + 1]] : []));
  if (plugins.some((p) => p === undefined || p.startsWith('--'))) throw new Error('--plugin needs a file or the name of a package.');
  const result = await build({ ...(out ? { outDir: out } : {}), docs: !argv.includes('--no-docs'), plugins, clean: out === undefined || argv.includes('--clean') });
  if (argv.includes('--quiet')) return;
  const lines = [
    `Built ${path.relative(process.cwd(), result.outDir) || '.'}`,
    `  aws-viz.js  ${kb(result.engine.bytes)} (${kb(result.engine.gzipBytes)} gzipped), budget ${kb(ENGINE_BUDGET_BYTES)}, from ${result.engine.inputs.length} files`,
    `  app.js      ${kb(result.app.bytes)} (${kb(result.app.gzipBytes)} gzipped)`,
    `  examples    ${result.examples.length}`,
    ...(result.plugins.length > 0 ? [`  plugins     ${result.plugins.join(', ')}`] : []),
    ...(result.docs ? [`  docs        ${result.docs.pages.length} pages${result.docs.warnings.length > 0 ? `, ${result.docs.warnings.length} warnings` : ''}`] : []),
    '  No Node.js built-in module or global is needed by either script.',
    ...result.engine.featureTests.map((t) => `  Allowed feature test: ${t.file} asks "typeof ${t.global}" before using it.`),
    ...(result.docs?.warnings ?? []).map((w) => `  docs warning: ${w}`),
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`${e instanceof PurityError ? e.message : (e.stack ?? e.message)}\n`);
    process.exit(1);
  });
}
