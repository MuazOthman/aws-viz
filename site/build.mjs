#!/usr/bin/env node
/**
 * Builds the documentation site: README.md and every Markdown file under docs/ become static HTML pages
 * in playground/dist/docs (or --out <folder>), with a shared layout and a sidebar made from the file list.
 *
 * The pages hold no script. Links between Markdown files are rewritten to the HTML pages; links to other
 * files of the repository go to GitHub.
 *
 * Usage: node site/build.mjs [--out <folder>] [--root <folder with README.md and docs/>] [--strict]
 *        --strict fails on broken links
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const require = createRequire(import.meta.url);
const { renderMarkdown, escapeHtml } = require('./markdown.cjs');

/** The pages have no script at all, so the policy is the playground's with scripts switched off. */
export const DOCS_CSP = "default-src 'none'; script-src 'none'; style-src 'self'; img-src 'self' data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

const REPOSITORY = 'https://github.com/MuazOthman/aws-viz';
const BRANCH = 'master';
const IMAGE_FILE = /\.(png|jpe?g|gif|svg|webp)$/i;

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const posix = (p) => p.split(path.sep).join('/');
const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');

function markdownFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => compare(a.name, b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...markdownFiles(full, base));
    else if (entry.isFile() && /\.md$/i.test(entry.name)) out.push(posix(path.relative(base, full)));
  }
  return out;
}

/** Source files (relative to the repository) and the page each becomes (relative to the output folder). */
export function listPages(root = ROOT) {
  const pages = [];
  const docs = markdownFiles(path.join(root, 'docs'));
  const hasIndex = docs.some((d) => d.toLowerCase() === 'index.md');
  if (fs.existsSync(path.join(root, 'README.md'))) pages.push({ source: 'README.md', output: hasIndex ? 'readme.html' : 'index.html' });
  for (const d of docs) pages.push({ source: `docs/${d}`, output: d.replace(/\.md$/i, '.html') });
  return pages;
}

const relative = (fromOutput, toOutput) => posix(path.posix.relative(path.posix.dirname(fromOutput), toOutput)) || path.posix.basename(toOutput);

function words(name) {
  const text = name.replace(/\.(md|html)$/i, '').replace(/[-_]+/g, ' ');
  return text === '' ? name : `${text[0].toUpperCase()}${text.slice(1)}`;
}

function sidebar(pages, current) {
  const link = (p) => `<li><a href="${escapeHtml(encodePath(relative(current.output, p.output)))}"${p === current ? ' aria-current="page"' : ''}>${escapeHtml(p.title)}</a></li>`;
  const top = pages.filter((p) => !p.output.includes('/'));
  const groups = new Map();
  for (const p of pages.filter((x) => x.output.includes('/'))) {
    const folder = path.posix.dirname(p.output);
    groups.set(folder, [...(groups.get(folder) ?? []), p]);
  }
  // The start page first, then the rest by title.
  const order = (list) => [...list].sort((a, b) => Number(b.output === 'index.html') - Number(a.output === 'index.html') || compare(a.title.toLowerCase(), b.title.toLowerCase()) || compare(a.output, b.output));
  const parts = [`<ul>\n${order(top).map(link).join('\n')}\n</ul>`];
  for (const folder of [...groups.keys()].sort(compare)) {
    const list = order(groups.get(folder));
    const open = list.includes(current) ? ' open' : '';
    parts.push(`<details${open}>\n<summary>${escapeHtml(folder.split('/').map(words).join(' / '))} (${list.length})</summary>\n<ul>\n${list.map(link).join('\n')}\n</ul>\n</details>`);
  }
  return parts.join('\n');
}

function layout({ page, pages, body, playground }) {
  const root = relative(page.output, 'docs.css');
  const home = relative(page.output, 'index.html');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(DOCS_CSP)}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(page.title)} - aws-viz</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="${escapeHtml(encodePath(root))}">
</head>
<body>
<a class="skip" href="#site-content">Skip to the text</a>
<header class="top">
<a class="brand" href="${escapeHtml(encodePath(home))}">aws-viz documentation</a>
<nav aria-label="Site">
${playground ? `<a href="${escapeHtml(encodePath(relative(page.output, '../index.html')))}">Playground</a>\n` : ''}<a href="${REPOSITORY}" rel="noreferrer">Source on GitHub</a>
</nav>
</header>
<div class="columns">
<nav class="sidebar" aria-label="Pages">
${sidebar(pages, page)}
</nav>
<main id="site-content">
${body}
<footer>
<p>Source of this page: <a href="${escapeHtml(`${REPOSITORY}/blob/${BRANCH}/${encodePath(page.source)}`)}" rel="noreferrer">${escapeHtml(page.source)}</a></p>
</footer>
</main>
</div>
</body>
</html>
`;
}

/**
 * Builds the site. Returns the pages written and the warnings (broken links, images that could not be
 * included). With `strict`, warnings are an error.
 */
export function buildDocs({ root = ROOT, outDir = path.join(ROOT, 'playground/dist/docs'), strict = false, playground = true } = {}) {
  outDir = path.resolve(outDir);
  const pages = listPages(root).map((p) => ({ ...p, text: fs.readFileSync(path.join(root, p.source), 'utf8') }));
  const bySource = new Map(pages.map((p) => [p.source.toLowerCase(), p]));
  const warnings = [];
  const assets = new Map();

  // Titles first: the sidebar of every page lists every other page.
  for (const p of pages) p.title = renderMarkdown(p.text).title ?? (p.source === 'README.md' ? 'aws-viz' : words(path.posix.basename(p.source)));

  /** The repository path a relative address in `page` points to, or undefined when it leaves the repository. */
  const target = (page, address) => {
    let decoded = address;
    try {
      decoded = decodeURIComponent(address);
    } catch {
      // Not percent-encoded: use it as written.
    }
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(page.source), decoded));
    return joined.startsWith('..') || path.posix.isAbsolute(decoded) ? undefined : joined;
  };

  for (const page of pages) {
    const resolveLink = (href) => {
      if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(href) || href.startsWith('#') || href.startsWith('//')) return href;
      const [, file, rest] = /^([^#?]*)(.*)$/.exec(href);
      if (file === '') return href;
      const repoPath = target(page, file);
      if (repoPath === undefined) {
        warnings.push(`${page.source}: the link "${href}" points outside the repository.`);
        return undefined;
      }
      const known = bySource.get(repoPath.toLowerCase());
      if (known) return `${encodePath(relative(page.output, known.output))}${rest}`;
      const full = path.join(root, repoPath);
      if (!fs.existsSync(full)) {
        warnings.push(`${page.source}: the link "${href}" points to ${repoPath}, which does not exist.`);
        return undefined;
      }
      // A file of the repository that is not a page of this site: show it on GitHub.
      return `${REPOSITORY}/${fs.statSync(full).isDirectory() ? 'tree' : 'blob'}/${BRANCH}/${encodePath(repoPath)}${rest}`;
    };
    const resolveImage = (src) => {
      if (/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(src)) return src;
      if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(src) || src.startsWith('//')) {
        warnings.push(`${page.source}: the image "${src}" is on another site and is shown as a link (the pages load nothing from other sites).`);
        return undefined;
      }
      const repoPath = target(page, src.replace(/[#?].*$/, ''));
      const full = repoPath === undefined ? undefined : path.join(root, repoPath);
      if (full === undefined || !IMAGE_FILE.test(full) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
        warnings.push(`${page.source}: the image "${src}" was not found or is not an image file.`);
        return undefined;
      }
      const name = `assets/${repoPath.replace(/[^A-Za-z0-9._/-]+/g, '-')}`;
      assets.set(name, full);
      return encodePath(relative(page.output, name));
    };
    const rendered = renderMarkdown(page.text, { resolveLink, resolveImage, reservedIds: ['site-content'] });
    page.html = layout({ page, pages, body: rendered.html, playground });
  }

  if (strict && warnings.length > 0) throw new Error(`The documentation has problems:\n${warnings.map((w) => `  ${w}`).join('\n')}`);

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  for (const page of pages) {
    const file = path.join(outDir, page.output);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, page.html);
  }
  for (const [name, full] of [...assets.entries()].sort((a, b) => compare(a[0], b[0]))) {
    const file = path.join(outDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(full, file);
  }
  fs.copyFileSync(path.join(here, 'style.css'), path.join(outDir, 'docs.css'));
  return { outDir, pages: pages.map((p) => ({ source: p.source, output: p.output, title: p.title })), warnings };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const out = value('--out');
  const root = value('--root');
  try {
    // --root reads README.md and docs/ from another folder; with it, --out is required.
    if (root && !out) throw new Error('--root needs --out.');
    const result = buildDocs({ ...(root ? { root: path.resolve(root), playground: false } : {}), ...(out ? { outDir: out } : {}), strict: argv.includes('--strict') });
    process.stdout.write(`Built ${result.pages.length} pages in ${path.relative(process.cwd(), result.outDir) || '.'}\n${result.warnings.map((w) => `  warning: ${w}\n`).join('')}`);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
