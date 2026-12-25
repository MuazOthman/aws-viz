#!/usr/bin/env node
/**
 * Writes shape-library/aws-viz.xml, the draw.io library of aws-viz shapes, from the catalog of kinds.
 *
 * Usage: node scripts/build-shape-library.js [--check] [--dist]
 *
 *   --check  Change nothing; fail if the file is not what the catalog gives. For CI.
 *   --dist   Use the built package in dist/ (run `yarn build` first) instead of the sources.
 *
 * Without --dist the sources are loaded through ts-node, without type checking, so no build is needed.
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const args = process.argv.slice(2);
const target = path.join(root, 'shape-library', 'aws-viz.xml');

function load() {
  if (args.includes('--dist')) {
    const built = path.join(root, 'dist', 'core');
    if (!fs.existsSync(path.join(built, 'library', 'index.js'))) {
      console.error('dist/core/library is missing. Run `yarn build` first, or leave out --dist.');
      process.exit(1);
    }
    return { library: require(path.join(built, 'library')), kinds: require(path.join(built, 'kinds')) };
  }
  require('ts-node').register({ transpileOnly: true, project: path.join(root, 'tsconfig.json') });
  return { library: require(path.join(root, 'src', 'core', 'library')), kinds: require(path.join(root, 'src', 'core', 'kinds')) };
}

const { library, kinds } = load();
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
