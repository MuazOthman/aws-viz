#!/usr/bin/env node
/**
 * Checks the Terraform output for real.
 *
 * For every diagram in "Sample Files" (and the built-in diagram of check-cdk.js that uses every
 * setting and arrow of the nine kinds) this script generates the Terraform files and then
 *   1. checks their structure itself (strings closed, braces balanced, no template left open),
 *   2. runs `terraform init -backend=false`, `terraform validate` and `terraform fmt -check`,
 *   3. does the same with OpenTofu (`tofu`),
 * for each binary it can find or download.
 *
 * Usage: node scripts/check-terraform.js [--only <name>] [--no-download]
 *
 * Binaries are looked for in <scratch>/tf-check/bin, then on PATH, and are otherwise downloaded from
 * releases.hashicorp.com and github.com/opentofu into the scratch folder (AWS_VIZ_CHECK_DIR, default:
 * <tmp>/aws-viz-check). If neither can be had, only step 1 runs, and the script says so and fails.
 */
import fs, { realpathSync } from 'fs';
import path from 'path';
import { loadEngine, diagrams, run, SCRATCH } from './check-cdk.js';

const WORK = path.join(SCRATCH, 'tf-check');
const BIN = path.join(WORK, 'bin');
const DOWNLOADS = {
  terraform: (v, arch) => `https://releases.hashicorp.com/terraform/${v}/terraform_${v}_linux_${arch}.zip`,
  tofu: (v, arch) => `https://github.com/opentofu/opentofu/releases/download/v${v}/tofu_${v}_linux_${arch}.zip`,
};
const VERSIONS = { terraform: process.env.TERRAFORM_VERSION || '1.17.3', tofu: process.env.OPENTOFU_VERSION || '1.13.13' };

/** Finds a binary, or downloads it. Returns its path, or undefined with the reason printed. */
function binary(name, download) {
  const local = path.join(BIN, name);
  if (fs.existsSync(local)) return local;
  const which = run('sh', ['-c', `command -v ${name}`]);
  if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
  if (!download) return undefined;
  if (process.platform !== 'linux') {
    console.log(`${name}: not installed, and this script only downloads it for Linux.`);
    return undefined;
  }
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const url = DOWNLOADS[name](VERSIONS[name], arch);
  // Downloaded files go into a folder of their own.
  const dir = path.join(WORK, 'download', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(BIN, { recursive: true });
  const zip = path.join(dir, `${name}.zip`);
  console.log(`${name}: downloading ${url}`);
  const dl = run('curl', ['-fsSL', '--max-time', '300', '-o', zip, url]);
  if (dl.status !== 0) {
    console.log(`${name}: download failed: ${dl.stderr.trim()}`);
    return undefined;
  }
  const unzip = run('python3', ['-I', '-c', 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extract(sys.argv[2], sys.argv[3])', zip, name, BIN]);
  if (unzip.status !== 0) {
    console.log(`${name}: could not unpack: ${unzip.stderr.trim()}`);
    return undefined;
  }
  fs.chmodSync(local, 0o755);
  return local;
}

/**
 * A structural check that needs no Terraform: every string and template is closed, every brace and
 * bracket has its partner, and nothing but comments, blocks and attributes is at the top level.
 * Returns a list of problems.
 */
function structure(text, file) {
  const problems = [];
  const stack = [];
  let line = 1;
  let i = 0;
  const fail = (message) => problems.push(`${file}:${line}: ${message}`);
  const string = () => {
    // At the opening quote. Handles escapes, $${ and %%{ (literal), and ${ ... } templates with nesting.
    i++;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '\n') return fail('string is not closed on its line');
      if (ch === '\\') { i += 2; continue; }
      if ((ch === '$' || ch === '%') && text[i + 1] === ch && text[i + 2] === '{') { i += 3; continue; }
      if ((ch === '$' || ch === '%') && text[i + 1] === '{') {
        i += 2;
        let depth = 1;
        while (i < text.length && depth > 0) {
          if (text[i] === '"') string();
          else if (text[i] === '{') { depth++; i++; }
          else if (text[i] === '}') { depth--; i++; }
          else if (text[i] === '\n') return fail('template is not closed on its line');
          else i++;
        }
        continue;
      }
      if (ch === '"') { i++; return undefined; }
      i++;
    }
    return fail('string is not closed');
  };
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n') { line++; i++; }
    else if (ch === '#') { while (i < text.length && text[i] !== '\n') i++; }
    else if (ch === '"') string();
    else if (ch === '{' || ch === '[' || ch === '(') { stack.push({ ch, line }); i++; }
    else if (ch === '}' || ch === ']' || ch === ')') {
      const open = stack.pop();
      const want = { '}': '{', ']': '[', ')': '(' }[ch];
      if (!open) fail(`'${ch}' has no partner`);
      else if (open.ch !== want) fail(`'${ch}' closes '${open.ch}' from line ${open.line}`);
      i++;
    } else i++;
  }
  for (const open of stack) problems.push(`${file}:${open.line}: '${open.ch}' is never closed`);
  return problems;
}

function copy(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (entry.name.startsWith('.terraform')) continue;
    if (entry.isDirectory()) copy(path.join(from, entry.name), path.join(to, entry.name));
    else fs.copyFileSync(path.join(from, entry.name), path.join(to, entry.name));
  }
}

function main() {
  const args = process.argv.slice(2);
  const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : undefined;
  const download = !args.includes('--no-download');
  fs.mkdirSync(WORK, { recursive: true });
  const engine = loadEngine();

  const tools = [];
  for (const name of ['terraform', 'tofu']) {
    const bin = binary(name, download);
    if (!bin) {
      console.log(`${name}: NOT AVAILABLE. Its validate step is skipped.`);
      continue;
    }
    const version = run(bin, ['version']).stdout.split('\n')[0];
    console.log(`${name}: ${version} (${bin})`);
    tools.push({ name, bin });
  }
  const cache = path.join(WORK, 'plugin-cache');
  fs.mkdirSync(cache, { recursive: true });
  const env = { ...process.env, TF_PLUGIN_CACHE_DIR: cache, TF_IN_AUTOMATION: '1', CHECKPOINT_DISABLE: '1', TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE: '1' };

  const apps = path.join(WORK, 'apps');
  fs.rmSync(apps, { recursive: true, force: true });
  let failed = tools.length === 0;
  const totals = Object.fromEntries(tools.map((t) => [t.name, { ok: 0, failed: 0 }]));
  let providerVersion;
  for (const d of diagrams(engine)) {
    if (only && !d.name.includes(only)) continue;
    if (d.cdkOptions) continue; // A variant of the CDK output only.
    const slug = d.name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
    const plan = engine.memoryProject({ 'app.drawio': d.text }, d.config).plan();
    const diagnostics = new engine.Diagnostics();
    const tf = engine.emitTerraform(plan.model, { ...engine.normaliseConfig(d.config), build: 'esbuild' }, engine.defaultCatalog(), diagnostics);
    const dir = path.join(apps, slug);
    const files = { ...tf.scaffolds, ...tf.generated };
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), content);
    }
    const blocks = Object.entries(tf.generated).reduce((n, [, c]) => n + (c.match(/^resource "/gm) || []).length, 0);
    console.log(`\n=== ${d.name}: ${blocks} resources in ${Object.keys(tf.generated).length} generated files`);
    for (const u of tf.unsupported) console.log(`  unsupported: ${u.reason}`);
    const problems = Object.entries(files).filter(([f]) => f.endsWith('.tf')).flatMap(([f, c]) => structure(c, f));
    console.log(`  structure: ${problems.length === 0 ? 'ok' : `${problems.length} PROBLEMS\n    ${problems.join('\n    ')}`}`);
    if (problems.length > 0) failed = true;

    for (const tool of tools) {
      const work = path.join(apps, `${slug}.${tool.name}`);
      copy(dir, work);
      const cwd = path.join(work, 'infra');
      const init = run(tool.bin, ['init', '-backend=false', '-input=false', '-no-color'], { cwd, env });
      if (init.status !== 0) {
        failed = true;
        totals[tool.name].failed++;
        console.log(`  ${tool.name} init FAILED:\n    ${(init.stderr || init.stdout).trim().split('\n').slice(0, 15).join('\n    ')}`);
        continue;
      }
      const lock = fs.existsSync(path.join(cwd, '.terraform.lock.hcl')) ? fs.readFileSync(path.join(cwd, '.terraform.lock.hcl'), 'utf8') : '';
      const provider = /provider "([^"]+)" \{\s*version\s*=\s*"([^"]+)"/.exec(lock);
      if (provider) providerVersion = `${provider[1]} ${provider[2]}`;
      const validate = run(tool.bin, ['validate', '-json', '-no-color'], { cwd, env });
      let result;
      try {
        result = JSON.parse(validate.stdout);
      } catch {
        result = { valid: false, error_count: 1, warning_count: 0, diagnostics: [{ severity: 'error', summary: validate.stderr || validate.stdout }] };
      }
      const fmt = run(tool.bin, ['fmt', '-check', '-recursive', '-no-color'], { cwd, env });
      const unformatted = fmt.stdout.trim().split('\n').filter(Boolean);
      const ok = result.valid && validate.status === 0;
      totals[tool.name][ok ? 'ok' : 'failed']++;
      if (!ok) failed = true;
      console.log(`  ${tool.name} validate: ${ok ? 'valid' : 'INVALID'}, ${result.error_count} errors, ${result.warning_count} warnings${provider ? ` (${provider[1].replace(/^registry\.[a-z.]+\//, '')} ${provider[2]})` : ''}; fmt: ${unformatted.length === 0 ? 'canonical' : `would change ${unformatted.join(', ')}`}`);
      for (const x of result.diagnostics || []) {
        const where = x.range ? ` (${x.range.filename}:${x.range.start.line})` : '';
        console.log(`    ${x.severity}: ${x.summary}${where}${x.detail ? `: ${String(x.detail).split('\n')[0]}` : ''}`);
      }
    }
  }
  console.log('');
  for (const t of tools) console.log(`${t.name}: ${totals[t.name].ok} diagrams valid, ${totals[t.name].failed} not`);
  if (providerVersion) console.log(`provider: ${providerVersion}`);
  if (tools.length === 0) console.log('NEITHER terraform NOR tofu WAS AVAILABLE: `validate` was NOT run. Only the structure check ran.');
  process.exitCode = failed ? 1 : 0;
}

export { structure };
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) main();
