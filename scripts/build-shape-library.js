#!/usr/bin/env node
/**
 * Writes shape-library/aws-viz.xml, the draw.io library of aws-viz shapes, from the catalog of kinds.
 *
 * Usage: node scripts/build-shape-library.js [--check] [--dist]
 *
 *   --check  Change nothing; fail if the file is not what the catalog gives. For CI.
 *   --dist   Use the built package in dist/ (run `pnpm build` first) instead of the sources.
 *
 * Without --dist the sources are loaded through tsx, without type checking, so no build is needed.
 */
import fs from 'fs';
import path from 'path';

const root = path.join(import.meta.dirname, '..');
const args = process.argv.slice(2);
const target = path.join(root, 'shape-library', 'aws-viz.xml');

async function load() {
  if (args.includes('--dist')) {
    const built = path.join(root, 'dist', 'core');
    if (!fs.existsSync(path.join(built, 'library', 'index.js'))) {
      console.error('dist/core/library is missing. Run `pnpm build` first, or leave out --dist.');
      process.exit(1);
    }
    return { library: await import('../dist/core/library/index.js'), kinds: await import('../dist/core/kinds/index.js') };
  }
  (await import('tsx/esm/api')).register();
  return { library: await import('../src/core/library/index.ts'), kinds: await import('../src/core/kinds/index.ts') };
}

const { library, kinds } = await load();
const text = library.buildShapeLibrary(kinds.defaultCatalog());
const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf-8') : undefined;

if (args.includes('--check')) {
  if (current !== text) {
    console.error('shape-library/aws-viz.xml is out of date. Run `node scripts/build-shape-library.js` and commit the result.');
    process.exit(1);
  }
  console.log('shape-library/aws-viz.xml is up to date.');
} else if (current === text) {
  console.log('shape-library/aws-viz.xml is up to date.');
} else {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  console.log(`Wrote shape-library/aws-viz.xml: ${library.shapeLibraryEntries(kinds.defaultCatalog()).length} entries.`);
}
