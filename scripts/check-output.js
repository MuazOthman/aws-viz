#!/usr/bin/env node
/**
 * Generated-output checks (section 11.2 of the plan). For every sample diagram:
 *   1. cfn-lint reports no errors
 *   2. the SAM transform succeeds and the result has no circular dependency
 *   3. every arrow in the model changes the template (a resource, trigger or permission)
 *   4. the generated project type-checks and bundles
 *   5. the generated starter tests pass
 *   6. a second run changes nothing
 *
 * Usage: node scripts/check-output.js [--strict] [--skip-project] [sample ...]
 *   --strict   Fail if a check cannot run, instead of only saying so. CI uses it.
 * Needs `pnpm build` first, and the Python tools (pip install -r scripts/requirements.txt) on the PATH.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

const root = path.join(import.meta.dirname, '..');
const lib = await import('../dist/index.js');
const args = process.argv.slice(2);
const strict = args.includes('--strict');
const skipProject = args.includes('--skip-project');
const wanted = args.filter((a) => !a.startsWith('--'));

function findSamples(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return findSamples(full);
    return /\.(drawio|xml)$/.test(e.name) ? [full] : [];
  });
}

function run(cmd, cmdArgs, options = {}) {
  const r = spawnSync(cmd, cmdArgs, { encoding: 'utf-8', maxBuffer: 256 * 1024 * 1024, ...options });
  return { ok: r.status === 0, status: r.status, missing: Boolean(r.error && r.error.code === 'ENOENT'), out: `${r.stdout || ''}${r.stderr || ''}`, stdout: r.stdout || '' };
}

/** Finds circular dependencies between resources of a CloudFormation template. */
function findCycle(template) {
  const names = new Set(Object.keys(template.Resources || {}));
  const deps = new Map();
  const collect = (node, out) => {
    if (Array.isArray(node)) return node.forEach((x) => collect(x, out));
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      if (k === 'Ref' && typeof v === 'string' && names.has(v)) out.add(v);
      else if (k === 'Fn::GetAtt') out.add(Array.isArray(v) ? v[0] : String(v).split('.')[0]);
      else if (k === 'Fn::Sub') {
        const text = Array.isArray(v) ? v[0] : v;
        for (const m of String(text).matchAll(/\$\{([A-Za-z0-9]+)(\.[^}]*)?\}/g)) if (names.has(m[1])) out.add(m[1]);
        if (Array.isArray(v)) collect(v[1], out);
      } else if (k === 'DependsOn') [].concat(v).forEach((x) => out.add(x));
      else collect(v, out);
    }
  };
  for (const [name, body] of Object.entries(template.Resources || {})) {
    const out = new Set();
    collect(body, out);
    out.delete(name);
    deps.set(name, [...out].filter((x) => names.has(x)));
  }
  const state = new Map();
  const stack = [];
  const visit = (n) => {
    if (state.get(n) === 2) return null;
    if (state.get(n) === 1) return [...stack.slice(stack.indexOf(n)), n];
    state.set(n, 1);
    stack.push(n);
    for (const d of deps.get(n) || []) {
      const cycle = visit(d);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(n, 2);
    return null;
  };
  for (const n of names) {
    const cycle = visit(n);
    if (cycle) return cycle;
  }
  return null;
}

/** Check 3: removing any one arrow must change the wanted template. */
function arrowsWithoutEffect(plan, catalog, config) {
  const full = JSON.stringify(plan.template);
  const silent = [];
  for (const c of plan.model.connections) {
    if (c.intent === 'document') continue;
    const model = { ...plan.model, connections: plan.model.connections.filter((x) => x.id !== c.id) };
    const without = lib.emitSam(model, config, catalog, new lib.Diagnostics());
    if (JSON.stringify(without.template) === full) silent.push(c);
  }
  return silent;
}

let sharedModules;
function projectChecks(dir, failures, name) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'));
  if (!sharedModules) {
    // One install shared by every sample: the union of what generated projects ask for.
    sharedModules = path.join(os.tmpdir(), 'aws-viz-check-modules');
    fs.mkdirSync(sharedModules, { recursive: true });
    const all = { name: 'check', private: true, dependencies: {}, devDependencies: {} };
    for (const sample of findSamples(path.join(root, 'Sample Files'))) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-deps-'));
      fs.copyFileSync(sample, path.join(tmp, path.basename(sample)));
      const p = lib.planProject({ root: tmp, diagrams: [path.basename(sample)] });
      if (p.writes['package.json']) {
        const j = JSON.parse(p.writes['package.json']);
        Object.assign(all.dependencies, j.dependencies);
        Object.assign(all.devDependencies, j.devDependencies);
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    const wantedPkg = JSON.stringify(all, null, 2);
    const pkgFile = path.join(sharedModules, 'package.json');
    if (!fs.existsSync(path.join(sharedModules, 'node_modules')) || !fs.existsSync(pkgFile) || fs.readFileSync(pkgFile, 'utf-8') !== wantedPkg) {
      fs.writeFileSync(pkgFile, wantedPkg);
      console.log('  installing dependencies of the generated projects (once) ...');
      const install = run('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: sharedModules });
      if (!install.ok) {
        failures.push(`${name}: npm install failed:\n${install.out.slice(-2000)}`);
        return;
      }
    }
  }
  fs.symlinkSync(path.join(sharedModules, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  const bin = (tool) => path.join(sharedModules, 'node_modules', '.bin', tool);
  const tsc = run(bin('tsc'), ['--noEmit', '-p', '.'], { cwd: dir });
  if (!tsc.ok) failures.push(`${name}: the generated project does not type-check:\n${tsc.out.slice(0, 3000)}`);
  const entries = Object.values(JSON.parse(run('python3', [path.join(import.meta.dirname, 'sam_transform.py'), path.join(dir, 'template.yaml')]).stdout || '{}').Resources || {})
    .filter((r) => r.Type === 'AWS::Lambda::Function')
    .map((r) => (r.Metadata && r.Metadata.BuildProperties ? r.Metadata.BuildProperties.EntryPoints : []))
    .flat();
  const handlerFiles = fs.existsSync(path.join(dir, 'src', 'handlers')) ? fs.readdirSync(path.join(dir, 'src', 'handlers')).map((h) => `src/handlers/${h}/${h}.ts`).filter((f) => fs.existsSync(path.join(dir, f))) : [];
  void entries;
  if (handlerFiles.length > 0) {
    const bundle = run(bin('esbuild'), [...handlerFiles, '--bundle', '--platform=node', '--target=es2022', '--outdir=.aws-viz-check-build', '--log-level=error'], { cwd: dir });
    if (!bundle.ok) failures.push(`${name}: the handlers do not bundle:\n${bundle.out.slice(0, 3000)}`);
    const tests = run(bin('vitest'), ['run'], { cwd: dir });
    if (!tests.ok) failures.push(`${name}: the starter tests fail:\n${tests.out.slice(-3000)}`);
  }
  void pkg;
}

function main() {
  const samples = findSamples(path.join(root, 'Sample Files')).filter((s) => wanted.length === 0 || wanted.some((w) => s.includes(w)));
  const failures = [];
  const skipped = new Set();
  const lint = run('cfn-lint', ['--version']);
  if (lint.missing) skipped.add('cfn-lint is not installed: check 1 was skipped');
  const sam = run('python3', ['-c', 'import samtranslator']);
  if (!sam.ok) skipped.add('aws-sam-translator is not installed: check 2 was skipped');

  for (const sample of samples) {
    const name = path.relative(path.join(root, 'Sample Files'), sample);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-check-'));
    try {
      fs.copyFileSync(sample, path.join(dir, path.basename(sample)));
      const diagrams = [path.basename(sample)];
      const plan = lib.planProject({ root: dir, diagrams });
      if (plan.blocked) {
        failures.push(`${name}: the plan has errors:\n${lib.formatDiagnostics(plan.changeSet.diagnostics.filter((d) => d.severity === 'error'))}`);
        continue;
      }
      lib.applyPlan(dir, plan);
      const template = path.join(dir, 'template.yaml');
      const before = failures.length;

      if (!lint.missing) {
        // With this option the exit code is 0 unless there is an error, so a cfn-lint that crashes counts as a failure too.
        const r = run('cfn-lint', ['--format', 'parseable', '--non-zero-exit-code', 'error', template]);
        const errors = r.out.split('\n').filter((l) => /:E\d{4}:/.test(l));
        if (errors.length > 0) failures.push(`${name}: cfn-lint errors:\n${errors.join('\n')}`);
        else if (!r.ok) failures.push(`${name}: cfn-lint did not finish (${r.status === null ? 'it was stopped' : `exit code ${r.status}`}):\n${r.out.slice(-2000)}`);
      }
      if (sam.ok) {
        const r = run('python3', [path.join(import.meta.dirname, 'sam_transform.py'), template]);
        let transformed;
        try {
          transformed = JSON.parse(r.stdout);
        } catch {
          transformed = { error: r.out };
        }
        if (transformed.error) failures.push(`${name}: the SAM transform failed: ${transformed.error}`);
        else {
          const cycle = findCycle(transformed);
          if (cycle) failures.push(`${name}: circular dependency after the SAM transform: ${cycle.join(' -> ')}`);
        }
      }
      const config = lib.loadConfig(dir).config;
      const silent = arrowsWithoutEffect(plan, lib.defaultCatalog(), { ...config, build: 'esbuild' });
      for (const c of silent) failures.push(`${name}: the arrow ${c.id} (${c.label || c.intent}) changes nothing in the template`);

      if (!skipProject && fs.existsSync(path.join(dir, 'package.json'))) projectChecks(dir, failures, name);

      for (const junk of ['node_modules', '.aws-viz-check-build']) fs.rmSync(path.join(dir, junk), { recursive: true, force: true });
      const second = lib.planProject({ root: dir, diagrams });
      if (second.changeSet.files.length > 0) failures.push(`${name}: a second run would change ${second.changeSet.files.map((f) => f.path).join(', ')}`);

      console.log(`${failures.length === before ? 'ok  ' : 'FAIL'}  ${name}  (${plan.model.resources.length} resources, ${plan.model.connections.length} connections)`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  for (const s of skipped) console.log(`note: ${s}`);
  if (skipProject) console.log('note: checks 4 and 5 (type-check, bundle and starter tests of the generated project) were skipped');
  if (strict && (skipped.size > 0 || skipProject)) failures.push('--strict: a check was skipped, see the notes above. Install what it needs with `pip install -r scripts/requirements.txt`.');
  if (samples.length === 0) failures.push(`no sample matches ${wanted.join(', ')}`);
  if (failures.length > 0) {
    console.error(`\n${failures.length} problem${failures.length === 1 ? '' : 's'}:\n\n${failures.join('\n\n')}`);
    process.exit(1);
  }
  console.log(`\nAll ${samples.length} samples pass.`);
}

main();
