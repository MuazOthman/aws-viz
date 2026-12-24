/** The documentation site: the Markdown converter (site/markdown.cjs) and the page builder (site/build.mjs). */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '..', '..');

interface Rendered {
  html: string;
  title?: string;
  headings: Array<{ level: number; text: string; id: string }>;
}
// A computed path: site/ is outside the TypeScript project of src/.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { renderMarkdown, safeUrl, slugify } = require(path.join(ROOT, 'site', 'markdown.cjs')) as {
  renderMarkdown(text: string, options?: { resolveLink?: (href: string) => string | undefined; resolveImage?: (src: string) => string | undefined; reservedIds?: string[] }): Rendered;
  safeUrl(url: string): string | undefined;
  slugify(text: string): string;
};
const html = (text: string, options?: Parameters<typeof renderMarkdown>[1]) => renderMarkdown(text, options).html;

describe('Markdown converter: escaping', () => {
  it('escapes HTML in every place text can appear', () => {
    const out = html(
      [
        '# Title <script>alert(1)</script>',
        '',
        'Text <img src=x onerror=alert(1)> & "quotes" <b>bold</b>',
        '',
        '<div onclick="alert(1)">a block of HTML</div>',
        '',
        '<script>alert(2)</script>',
        '',
        '- item <svg onload=alert(1)>',
        '',
        '> quote <iframe src="https://example.com"></iframe>',
        '',
        '| a <i>x</i> | b |',
        '|---|---|',
        '| <script>1</script> | `<code>` |',
        '',
        '```html',
        '<script>alert(3)</script>',
        '```',
        '',
        '<!-- a comment',
        'over two lines --> shown after the comment',
        '',
        'In a line <!-- hidden --> too, but `<!-- kept in code -->`.',
      ].join('\n'),
    );
    expect(out).not.toMatch(/<(script|img|svg|iframe|b|i)\b/i);
    expect(out).not.toMatch(/<div(?! class="table" tabindex="0">)/);
    expect(out).not.toMatch(/<!--/);
    expect(out).not.toMatch(/a comment|over two lines|hidden/);
    expect(out).toContain('<p>shown after the comment</p>');
    expect(out).toContain('<p>In a line  too, but <code>&lt;!-- kept in code --&gt;</code>.</p>');
    expect(out).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(out).toContain('Text &lt;img src=x onerror=alert(1)&gt; &amp; &quot;quotes&quot; &lt;b&gt;bold&lt;/b&gt;');
    expect(out).toContain('<code class="language-html">&lt;script&gt;alert(3)&lt;/script&gt;\n</code>');
    expect(out).toContain('<code>&lt;code&gt;</code>');
    // Only tags the converter writes itself are in the output.
    const tags = new Set([...out.matchAll(/<\/?([a-z0-9]+)/g)].map((m) => m[1]));
    expect([...tags].sort()).toEqual(['a', 'blockquote', 'code', 'div', 'h1', 'li', 'p', 'pre', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul'].sort());
    expect(out.match(/<div/g)).toEqual(['<div']); // the wrapper of the table
  });

  it('does not let a link, an image, a title or a code language break out of its attribute', () => {
    const out = html(['[x](https://example.com/"onmouseover="alert(1))', '![a"b<c](pic.png "t\\"><script>")', '[t](page.md "a\\"b")', '', '```"><script>alert(1)</script>', 'x', '```'].join('\n'));
    expect(out).not.toMatch(/<script/i);
    expect(out).not.toMatch(/"\s*onmouseover="/);
    expect(out).toContain('href="https://example.com/&quot;onmouseover=&quot;alert(1)"');
    expect(out).toContain('<img src="pic.png" alt="a&quot;b&lt;c" title="t&quot;&gt;&lt;script&gt;">');
    expect(out).toContain('<a href="page.md" title="a&quot;b">t</a>');
    expect(out).toMatch(/<pre><code class="language-[A-Za-z0-9_+#.-]*">x\n<\/code><\/pre>/);
  });

  it('refuses link targets that could run script', () => {
    for (const target of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'java\tscript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:x', 'file:///etc/passwd', '//example.com/x']) {
      expect(safeUrl(target)).toBeUndefined();
    }
    const out = html('[click](javascript:alert(1)) and <javascript:alert(2)> and ![i](javascript:alert(3))');
    expect(out).not.toMatch(/href=|src=/);
    expect(out).toContain('click');
    for (const target of ['https://example.com/a?b=1#c', 'http://example.com', 'mailto:a@example.com', 'other.html#part', '../up/page.html', '#part', 'a:b/c'.replace(':', '%3A')]) {
      expect(safeUrl(target)).toBe(target);
    }
  });
});

describe('Markdown converter: blocks and inline text', () => {
  it('converts headings, paragraphs and emphasis', () => {
    const out = html('# One\n\nSome *emphasis*, **strong**, ~~gone~~ and `code`.\nSecond line.\n\nSetext\n------\n\nsnake_case_name and 2 * 3 * 4 stay as they are.');
    expect(out).toContain('<h1 id="one">One <a class="anchor" href="#one" aria-label="Link to the section One">#</a></h1>');
    expect(out).toContain('<p>Some <em>emphasis</em>, <strong>strong</strong>, <del>gone</del> and <code>code</code>.\nSecond line.</p>');
    expect(out).toContain('<h2 id="setext">Setext');
    expect(out).toContain('<p>snake_case_name and 2 * 3 * 4 stay as they are.</p>');
  });

  it('converts lists, nested lists and numbered lists', () => {
    const out = html('- one\n- two\n  continued\n  - inner `x`\n  - inner 2\n- three\n\n3. third\n4. fourth\n\n- [x] done\n- [ ] open');
    expect(out.replace(/\n/g, '')).toContain('<ul><li>one</li><li>two continued<ul><li>inner <code>x</code></li><li>inner 2</li></ul></li><li>three</li></ul>'.replace('two continued', 'twocontinued'));
    expect(out).toContain('<ol start="3">\n<li>third</li>\n<li>fourth</li>\n</ol>');
    expect(out).toContain('<li><input type="checkbox" disabled checked> done</li>');
    expect(out).toContain('<li><input type="checkbox" disabled> open</li>');
  });

  it('keeps paragraphs inside list items that are separated by blank lines', () => {
    const out = html('1. first\n\n   more about first\n\n2. second');
    expect(out).toContain('<li><p>first</p>\n<p>more about first</p></li>');
  });

  it('converts tables, with alignment, inline markup and escaped pipes', () => {
    const out = html('| Folder | What | N |\n|:---|:---:|---:|\n| `src/core` | a \\| b and **bold** | 1 |\n| only one cell |\n\nAfter.');
    expect(out).toContain('<thead><tr><th class="align-left">Folder</th><th class="align-center">What</th><th class="align-right">N</th></tr></thead>');
    expect(out).toContain('<tr><td class="align-left"><code>src/core</code></td><td class="align-center">a | b and <strong>bold</strong></td><td class="align-right">1</td></tr>');
    expect(out).toContain('<tr><td class="align-left">only one cell</td><td class="align-center"></td><td class="align-right"></td></tr>');
    expect(out).toContain('<p>After.</p>');
    expect(out).not.toMatch(/style=/);
  });

  it('keeps fenced code as it is, and shows mermaid blocks as plain code', () => {
    const out = html('```ts\nconst a = "<b>" && 1; // *not emphasis* [not a link](x)\n\n# not a heading\n```\n\n~~~\ntilde fence with ``` inside\n~~~\n\n```mermaid\nflowchart LR\n  A --> B\n```');
    expect(out).toContain('<pre><code class="language-ts">const a = &quot;&lt;b&gt;&quot; &amp;&amp; 1; // *not emphasis* [not a link](x)\n\n# not a heading\n</code></pre>');
    expect(out).toContain('<pre><code>tilde fence with ``` inside\n</code></pre>');
    expect(out).toContain('<pre><code class="language-mermaid">flowchart LR\n  A --&gt; B\n</code></pre>');
    expect(renderMarkdown('```\n# not a heading\n```').headings).toEqual([]);
  });

  it('converts blockquotes, rules, line breaks and images', () => {
    const out = html('> quoted **text**\n> second line\n>\n> - item\n\n---\n\nline one  \nline two\n\n![A picture](img/a.png "The title")');
    expect(out).toContain('<blockquote>\n<p>quoted <strong>text</strong>\nsecond line</p>\n<ul>\n<li>item</li>\n</ul>\n</blockquote>');
    expect(out).toContain('<hr>');
    expect(out).toContain('line one<br>\nline two');
    expect(out).toContain('<img src="img/a.png" alt="A picture" title="The title">');
  });

  it('converts inline links, reference links, automatic links and bare addresses', () => {
    const out = html('See [the **guide**](guide.md "Guide"), [ref][r], [r], <https://example.com/a> and https://example.com/b. Not [a link].\n\n[r]: https://example.com/ref "Ref"');
    expect(out).toContain('<a href="guide.md" title="Guide">the <strong>guide</strong></a>');
    expect(out).toContain('<a href="https://example.com/ref" rel="noreferrer" title="Ref">ref</a>');
    expect(out).toContain('<a href="https://example.com/ref" rel="noreferrer" title="Ref">r</a>');
    expect(out).toContain('<a href="https://example.com/a" rel="noreferrer">https://example.com/a</a>');
    expect(out).toContain('<a href="https://example.com/b" rel="noreferrer">https://example.com/b</a>.');
    expect(out).toContain('Not [a link].');
    expect(out).not.toContain('[r]:');
  });

  it('does not treat code as markup', () => {
    const out = html('Use `**not bold**`, ``a ` tick`` and `[x](y)`.');
    expect(out).toBe('<p>Use <code>**not bold**</code>, <code>a ` tick</code> and <code>[x](y)</code>.</p>');
  });
});

describe('Markdown converter: links and anchors', () => {
  it('passes every link and image through the functions it is given', () => {
    const seen: string[] = [];
    const out = html('[a](one.md#part) [b](https://example.com) [c](missing.md) ![i](pic.png) ![j](https://example.com/far.png)', {
      resolveLink: (href) => {
        seen.push(href);
        return href === 'missing.md' ? undefined : href.replace(/\.md(#|$)/, '.html$1');
      },
      resolveImage: (src) => (src.startsWith('https:') ? undefined : `assets/${src}`),
    });
    expect(seen).toEqual(['one.md#part', 'https://example.com', 'missing.md']);
    expect(out).toContain('<a href="one.html#part">a</a>');
    expect(out).toContain('<a href="https://example.com" rel="noreferrer">b</a>');
    expect(out).toContain(' c ');
    expect(out).not.toContain('missing');
    expect(out).toContain('<img src="assets/pic.png" alt="i">');
    // An image on another site is not loaded: it becomes a link.
    expect(out).toContain('<a href="https://example.com/far.png" rel="noreferrer">j</a>');
    expect(out).not.toContain('<img src="https:');
  });

  it('gives every heading an ID that is unique on the page', () => {
    const result = renderMarkdown('# Setup\n\n## Setup\n\n## Setup\n\n## Setup 1\n\n## `code` & <tags>!\n\n## \n\n## Ünïcödé Heading\n\n## site content', { reservedIds: ['site-content'] });
    const ids = result.headings.map((h) => h.id);
    expect(ids).toEqual(['setup', 'setup-1', 'setup-2', 'setup-1-1', 'code--tags', 'section', 'ünïcödé-heading', 'site-content-1']);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(result.html).toContain(`id="${id}"`);
    expect((result.html.match(/ id="/g) ?? []).length).toBe(ids.length);
    expect(result.title).toBe('Setup');
    expect(result.headings[4]).toEqual({ level: 2, text: 'code & <tags>!', id: 'code--tags' });
    expect(result.html).toContain('<h2 id="code--tags"><code>code</code> &amp; &lt;tags&gt;! <a class="anchor" href="#code--tags" aria-label="Link to the section code &amp; &lt;tags&gt;!">#</a></h2>');
  });

  it('understands an empty named anchor, and nothing more of HTML', () => {
    const result = renderMarkdown('# Kinds\n\n<a id="awssqsqueue"></a>`aws.sqs.queue` · holds data\n\n<a id="kinds"></a>again <a id="awssqsqueue"></a>twice\n\n<a id="x" onclick="alert(1)"></a> <a id="y">text</a> <a href="https://example.com" id="z"></a> <a id="1bad"></a> <a id=\'q\'></a>');
    expect(result.html).toContain('<p><a id="awssqsqueue"></a><code>aws.sqs.queue</code> · holds data</p>');
    // A name that is already taken, by a heading or an earlier anchor, is not written twice.
    expect(result.html).toContain('<p>again twice</p>');
    expect(result.html.match(/ id="/g)).toHaveLength(2);
    expect(result.html).not.toMatch(/onclick="|<a id="[xyz1q]"|<a href="https:\/\/example.com" id/);
    expect(result.html).toContain('&lt;a id=&quot;x&quot; onclick=&quot;alert(1)&quot;&gt;&lt;/a&gt;');
    expect(renderMarkdown('## A <a id="named"></a> heading').headings).toEqual([{ level: 2, text: 'A  heading', id: 'a--heading' }]);
  });

  it('makes the IDs GitHub makes for common headings', () => {
    expect(slugify('Adding a service')).toBe('adding-a-service');
    expect(slugify('The model in one paragraph')).toBe('the-model-in-one-paragraph');
    expect(slugify('`aws-viz plan` (and apply)')).toBe('aws-viz-plan-and-apply');
    expect(slugify('What is new in 0.1?')).toBe('what-is-new-in-01');
  });
});

describe('documentation site builder', () => {
  let work: string;
  let out: string;
  let run: ReturnType<typeof spawnSync>;
  const read = (file: string) => fs.readFileSync(path.join(out, file), 'utf8');

  beforeAll(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-docs-'));
    out = path.join(work, 'out');
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
      fs.writeFileSync(path.join(work, file), text);
    };
    write('README.md', '# Project <b>\n\nStart with [the guide](docs/guide.md#install) or a [code](docs/diagnostics/AVZ101.md). See [the sample](samples/a%20b.drawio) and [gone](docs/gone.md).\n\n![Logo](docs/img/logo.png) ![Far](https://example.com/far.png)\n');
    write('docs/guide.md', '# The guide\n\n## Install\n\nBack to [the start](../README.md), on to [a code](diagnostics/AVZ101.md#fix), the [source](../src/x.ts), [outside](../../etc/passwd), [here](#install) and <https://example.com/>.\n');
    write('docs/diagnostics/AVZ101.md', '# AVZ101: Not a diagram\n\n## Fix\n\nSee [the guide](../guide.md) and [the other code](AVZ102.md).\n');
    write('docs/diagnostics/AVZ102.md', 'No heading here, so the title comes from the file name.\n');
    write('docs/img/logo.png', 'png');
    write('samples/a b.drawio', '<mxfile/>');
    write('src/x.ts', 'export {};');
    run = spawnSync(process.execPath, [path.join(ROOT, 'site', 'build.mjs'), '--root', work, '--out', out], { cwd: ROOT, encoding: 'utf8' });
  }, 60_000);

  afterAll(() => fs.rmSync(work, { recursive: true, force: true }));

  it('writes one page for the README and one for every Markdown file under docs/', () => {
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    const list = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(path.join(dir, e.name)).map((f) => `${e.name}/${f}`) : [e.name])).sort();
    expect(list(out)).toEqual(['assets/docs/img/logo.png', 'diagnostics/AVZ101.html', 'diagnostics/AVZ102.html', 'docs.css', 'guide.html', 'index.html']);
  });

  it('rewrites links between Markdown files to the pages, from any folder', () => {
    expect(read('index.html')).toContain('<a href="guide.html#install">the guide</a>');
    expect(read('index.html')).toContain('<a href="diagnostics/AVZ101.html">code</a>');
    expect(read('guide.html')).toContain('<a href="index.html">the start</a>');
    expect(read('guide.html')).toContain('<a href="diagnostics/AVZ101.html#fix">a code</a>');
    expect(read('guide.html')).toContain('<a href="#install">here</a>');
    expect(read('diagnostics/AVZ101.html')).toContain('<a href="../guide.html">the guide</a>');
    expect(read('diagnostics/AVZ101.html')).toContain('<a href="AVZ102.html">the other code</a>');
  });

  it('sends links to other files of the repository to GitHub, and reports links that lead nowhere', () => {
    expect(read('guide.html')).toContain('<a href="https://github.com/MuazOthman/aws-viz/blob/master/src/x.ts" rel="noreferrer">source</a>');
    expect(read('index.html')).toContain('<a href="https://github.com/MuazOthman/aws-viz/blob/master/samples/a%20b.drawio" rel="noreferrer">the sample</a>');
    expect(read('index.html')).not.toContain('gone.md');
    expect(read('guide.html')).not.toContain('passwd');
    expect(run.stdout).toContain('warning: README.md: the link "docs/gone.md" points to docs/gone.md, which does not exist.');
    expect(run.stdout).toContain('warning: docs/guide.md: the link "../../etc/passwd" points outside the repository.');
    const strict = spawnSync(process.execPath, [path.join(ROOT, 'site', 'build.mjs'), '--root', work, '--out', path.join(work, 'strict'), '--strict'], { cwd: ROOT, encoding: 'utf8' });
    expect(strict.status).toBe(1);
    expect(fs.existsSync(path.join(work, 'strict'))).toBe(false);
  });

  it('copies local images and does not load images from other sites', () => {
    expect(read('index.html')).toContain('<img src="assets/docs/img/logo.png" alt="Logo">');
    expect(read('index.html')).toContain('<a href="https://example.com/far.png" rel="noreferrer">Far</a>');
    expect(read('index.html')).not.toMatch(/<img[^>]+src="https?:/);
  });

  it('gives every page the layout, a sidebar from the file list, and a policy that allows no script', () => {
    for (const page of ['index.html', 'guide.html', 'diagnostics/AVZ101.html', 'diagnostics/AVZ102.html']) {
      const text = read(page);
      expect(text).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; script-src &#39;none&#39;; style-src &#39;self&#39;; img-src &#39;self&#39; data:; connect-src &#39;none&#39;; frame-src &#39;none&#39;; form-action &#39;none&#39;; base-uri &#39;none&#39;">`);
      expect(text).not.toMatch(/<script\b|<style\b|\sstyle=|\son[a-z]+=/i);
      expect(text.match(/aria-current="page"/g)).toHaveLength(1);
      expect(text).toContain(`<link rel="stylesheet" href="${page.includes('/') ? '../' : ''}docs.css">`);
    }
    const index = read('index.html');
    expect(index).toContain('<title>Project &lt;b&gt; - aws-viz</title>');
    expect(index).toContain('<li><a href="index.html" aria-current="page">Project &lt;b&gt;</a></li>\n<li><a href="guide.html">The guide</a></li>');
    expect(index).toContain('<details>\n<summary>Diagnostics (2)</summary>\n<ul>\n<li><a href="diagnostics/AVZ101.html">AVZ101: Not a diagram</a></li>\n<li><a href="diagnostics/AVZ102.html">AVZ102</a></li>');
    // The group of the current page is open, and its links are relative to that folder.
    expect(read('diagnostics/AVZ102.html')).toContain('<details open>');
    expect(read('diagnostics/AVZ102.html')).toContain('<li><a href="../guide.html">The guide</a></li>');
    expect(read('diagnostics/AVZ102.html')).toContain('<li><a href="AVZ102.html" aria-current="page">AVZ102</a></li>');
  });

  it('builds the real documentation of this repository', () => {
    const real = path.join(work, 'real');
    const result = spawnSync(process.execPath, [path.join(ROOT, 'site', 'build.mjs'), '--out', real], { cwd: ROOT, encoding: 'utf8' });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(fs.existsSync(path.join(real, 'index.html'))).toBe(true);
    const internals = fs.readFileSync(path.join(real, 'internals.html'), 'utf8');
    expect(internals).toContain('<h2 id="adding-a-service">Adding a service');
    expect(internals).toContain('<th>Folder</th><th>What is there</th>');
    expect(internals).not.toMatch(/<script\b/i);
  }, 60_000);
});
