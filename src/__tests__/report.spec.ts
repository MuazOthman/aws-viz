import { defaultCatalog } from '../core/kinds';
import type { AppModel, ChangeSet, Diagnostic } from '../core/model';
import { changeSetFromModels } from '../core/render';
import {
  annotations, buildPrComment, codeFence, COMMENT_MARKER, decideCheck, escapeInline, formatAnnotations, GITHUB_COMMENT_LIMIT, hardenMarkdown, logLine, parseFailOn, safeUrl,
  splitFindings, statefulRemovals, summarise, utf8Length,
} from '../core/report';
import { drawio, memoryProject, TestPage } from '../testing';

const catalog = defaultCatalog();
const model = (page: TestPage): AppModel => memoryProject({ 'app.drawio': drawio(page) }).plan().model;

const BEFORE: TestPage = {
  shapes: [
    { id: 'f', type: 'function', label: 'Get Items' },
    { id: 't', type: 'table', label: 'Items' },
    { id: 'b', type: 'bucket', label: 'Old Files' },
  ],
  edges: [
    { id: 'e1', from: 'f', to: 't', label: 'read' },
    { id: 'e2', from: 'f', to: 'b', label: 'write' },
  ],
};
const AFTER: TestPage = {
  shapes: [
    { id: 'f', type: 'function', label: 'Get Items', props: { timeout: '60' } },
    { id: 't', type: 'table', label: 'Items' },
    { id: 'q', type: 'queue', label: 'Jobs' },
    { id: 'g', type: 'function', label: 'Worker' },
  ],
  edges: [
    { id: 'e1', from: 'f', to: 't', label: 'read' },
    { id: 'e3', from: 'f', to: 'q', label: 'send' },
    { id: 'e4', from: 'q', to: 'g' },
  ],
};

const finding = (code: string, message: string, severity: Diagnostic['severity'] = 'warning', extra: Partial<Diagnostic> = {}): Diagnostic => ({ code, severity, message, shapes: [], ...extra });

function inputs(beforePage: TestPage = BEFORE, afterPage: TestPage = AFTER) {
  const before = model(beforePage);
  const after = model(afterPage);
  const changeSet = changeSetFromModels(before, after, catalog);
  return { model: after, before, changeSet, catalog, planText: 'app.drawio compared with main\n\n  + Jobs  (SQS queue)\n' };
}

/** What GitHub would see as structure: the text with every code fence taken out. */
function outsideFences(comment: string): string {
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of comment.split('\n')) {
    const m = /^(`{3,})/.exec(line);
    if (fence === undefined && m) fence = m[1];
    else if (fence !== undefined && new RegExp(`^\`{${fence.length},}\\s*$`).test(line)) fence = undefined;
    else if (fence === undefined) out.push(line);
  }
  expect(fence).toBeUndefined();
  return out.join('\n');
}

describe('buildPrComment', () => {
  it('starts with the marker and one summary line', () => {
    const i = inputs();
    const review = [finding('AVZ501', 'new one'), finding('AVZ502', 'old one')];
    const comment = buildPrComment({ ...i, review, reviewBefore: [finding('AVZ502', 'old one')], pendingFiles: ['template.yaml'] });
    const lines = comment.split('\n');
    expect(lines[0]).toBe(COMMENT_MARKER);
    expect(comment.split(COMMENT_MARKER)).toHaveLength(2);
    expect(lines[3]).toBe('**2 added, 1 changed, 1 removed · 1 stateful resource removed or replaced · 2 permission changes · 1 new finding · generated files out of date**');
    expect(utf8Length(comment)).toBeLessThan(GITHUB_COMMENT_LIMIT);
  });

  it('has the sections in order', () => {
    const i = inputs();
    const comment = buildPrComment({ ...i, review: [finding('AVZ501', 'new one')], reviewBefore: [], costMarkdown: '### Estimated monthly cost\n\n| Resource | A month |\n|---|---|\n| Jobs | $1.00 |\n', pendingFiles: ['template.yaml'], runUrl: 'https://github.com/o/r/actions/runs/12' });
    const order = ['### Diagram', '```mermaid', '### Resource changes', '<details><summary>Plan as text</summary>', '### Permission changes', '### Estimated monthly cost', '### New findings', '### Generated files out of date', 'https://github.com/o/r/actions/runs/12'];
    const at = order.map((s) => comment.indexOf(s));
    expect(at.every((n) => n >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    // The diagram marks what changed and still shows what was removed.
    const mermaid = /```mermaid\n([\s\S]*?)\n```/.exec(comment)![1];
    expect(mermaid).toMatch(/^flowchart LR/);
    expect(mermaid).toContain('class Jobs,Worker added');
    expect(mermaid).toContain('OldFiles');
    expect(mermaid).toContain('removed');
    // The table of resources, with the symbols of the plan.
    expect(comment).toContain('| + | Jobs | queue | new |');
    expect(comment).toMatch(/\| − \| OldFiles \(Old Files\) \| bucket \| removed\. \*\*Stateful/);
    expect(comment).toMatch(/\| ~ \| GetItems \(Get Items\) \| function \| timeout&#58; /);
    expect(comment).toContain('| Added | medium | Get Items (GetItems) | Jobs |');
    expect(comment).toContain('+ Jobs  (SQS queue)');
  });

  it('is the same text every time', () => {
    expect(buildPrComment(inputs())).toBe(buildPrComment(inputs()));
  });

  it('lists new findings only, and counts the others', () => {
    const now = [finding('AVZ501', 'A is public', 'error', { hint: 'Make it private.' }), finding('AVZ502', 'B has no alarm'), finding('AVZ502', 'C has no alarm'), finding('AVZ503', 'D')];
    const before = [finding('AVZ502', 'B has no alarm'), finding('AVZ503', 'D'), finding('AVZ599', 'gone now')];
    expect(splitFindings(now, before).fresh.map((d) => d.message)).toEqual(['A is public', 'C has no alarm']);
    const comment = buildPrComment({ ...inputs(), review: now, reviewBefore: before });
    expect(comment).toContain('2 new findings. 2 findings were already there before this change and are not listed.');
    expect(comment).toContain('| Error | AVZ501 | A is public<br><sub>Make it private&#46;</sub> |');
    expect(comment).toContain('C has no alarm');
    expect(comment).not.toContain('B has no alarm');
    expect(comment).not.toContain('gone now');
    // The same code with another message is a new finding; without a base every finding is listed.
    const all = buildPrComment({ ...inputs(), review: now });
    expect(all).toContain('### Findings');
    expect(all).toContain('B has no alarm');
    expect(summarise({ ...inputs(), review: now }).text).toContain('4 findings');
    expect(buildPrComment({ ...inputs(), review: before, reviewBefore: before })).toContain('No new findings. 3 findings were already there');
    expect(buildPrComment(inputs())).not.toContain('indings\n');
  });

  it('says so when nothing changed', () => {
    const i = inputs(BEFORE, BEFORE);
    const comment = buildPrComment({ ...i, review: [], reviewBefore: [] });
    expect(comment).toContain('**no resource changes · no permission changes · no new findings**');
    expect(comment).toContain('No resource changes.');
    expect(comment).toContain('No permission changes.');
  });

  describe('hostile text from a diagram', () => {
    const HOSTILE = [
      '```\n</details>\n<!-- aws-viz-report -->',
      '</details><script>alert(1)</script>',
      '<!-- x --> -->',
      '@org/team and @octocat',
      '[x](javascript:alert(1))',
      '![](http://evil.example/p.png)',
      'a | b | c',
      'line one\nline two\n# heading',
      '::error::boom',
      'see #1 and GH-2 and https://evil.example and www.evil.example',
      '`code` *bold* _it_ ~~s~~ <img src=x onerror=alert(1)>',
      '\u202eevil\u202c \u0000 \u2028',
    ];

    function hostileInputs(text: string) {
      const page: TestPage = {
        shapes: [
          { id: 'f', type: 'function', label: `Fn ${text}` },
          { id: 'q', type: 'queue', label: `Q ${text}`, props: { visibility: '45' } },
        ],
        edges: [{ id: 'e', from: 'f', to: 'q', label: `send\n${text}` }],
      };
      const i = inputs({ shapes: [{ id: 'old', type: 'bucket', label: `Old ${text}` }, { id: 'q', type: 'queue', label: `Was ${text}` }] }, page);
      const review = [finding(`AVZ${text}`, `Message ${text}`, 'error', { hint: `Hint ${text}` })];
      return { ...i, planText: `plan\n${text}\n  + ${text}\n`, review, reviewBefore: [], pendingFiles: [`src/${text}.ts`] };
    }

    it.each(HOSTILE.map((t, n) => [n, t] as const))('case %i stays text', (_n, text) => {
      const comment = buildPrComment(hostileInputs(text));
      expect(comment.startsWith(`${COMMENT_MARKER}\n`)).toBe(true);
      const md = outsideFences(comment);
      expect(md.split('<!--')).toHaveLength(2);
      expect(md.split('-->')).toHaveLength(2);
      // The only HTML is what aws-viz writes itself.
      const tags = (md.match(/<[^>]*>/g) ?? []).filter((t) => !['<!-- aws-viz-report -->', '<details>', '</details>', '<summary>', '</summary>', '<sub>', '</sub>', '<br>'].includes(t));
      expect(tags).toEqual([]);
      expect(md.split('<details>')).toHaveLength(2);
      expect(md.split('</details>')).toHaveLength(2);
      // No mention, reference, link, image, code or emphasis outside the fences.
      expect(md).not.toMatch(/@[A-Za-z0-9]/);
      expect(md).not.toMatch(/&#64;(?!&#8203;)/);
      expect(md).not.toMatch(/(?<!&)#\d|&#35;\d/);
      expect(md).not.toMatch(/GH-\d|GH&#45;\d/);
      expect(md).not.toMatch(/\]\(|!\[|javascript:/);
      expect(md).not.toMatch(/https?:\/\/|www\./);
      expect(md).not.toMatch(/&#58;(\/\/|&#47;&#47;)/);
      expect(md.replace(/Run `aws-viz generate`/, '')).not.toContain('`');
      expect(md).not.toMatch(/~~|\*bold\*|::error::/);
      // eslint-disable-next-line no-control-regex
      expect(comment).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2028\u2029]/);
      // Tables keep their shape: every row of a table has as many cells as its header.
      const rows = md.split('\n');
      rows.forEach((line, n) => {
        if (!/^\|[\s:|-]+\|$/.test(line)) return;
        const cells = (l: string) => l.split('|').length;
        for (let k = n + 1; k < rows.length && rows[k].startsWith('|'); k++) expect(cells(rows[k])).toBe(cells(rows[n - 1]));
      });
      // No line of the text can become a heading, a quote or a list of its own.
      for (const line of rows) if (/^\s*(#{1,6} |> )/.test(line)) expect(line).toMatch(/^#{2,3} [A-Za-z -]+$/);
    });

    it('fences the plan with more backticks than the text has', () => {
      const comment = buildPrComment({ ...inputs(), planText: 'a\n```\n</details>\n`````` x\n~~~\n' });
      expect(comment).toContain('```````text\na\n```\n</details>\n`````` x\n~~~\n```````');
      expect(codeFence(['x']).open).toBe('```text');
    });

    it('escapes and hardens', () => {
      expect(escapeInline('@a #1 <b> a|b `c`')).toBe('&#64;&#8203;a &#35;&#8203;1 &#60;b&#62; a&#124;b &#96;c&#96;');
      expect(escapeInline('a\n\n# b\r\nc')).toBe('a &#35;&#8203; b c');
      expect(escapeInline('x'.repeat(500), 10)).toBe('xxxxxxxxx…');
      expect(hardenMarkdown('a\\#1 &#64;x @y <b> <!-- -->')).toBe('a&#35;&#8203;1 &#64;&#8203;x &#64;&#8203;y &lt;b> &lt;!-- --&gt;');
      expect(hardenMarkdown('\\`a\\` \\| \\*b\\*')).toBe('&#96;a&#96; &#124; &#42;b&#42;');
      expect(hardenMarkdown('<details>', { html: true })).toBe('<details>');
      expect(safeUrl('https://github.com/o/r/actions/runs/1')).toBe('https://github.com/o/r/actions/runs/1');
      for (const bad of ['http://github.com/', 'javascript:alert(1)', 'https://x/a)b', 'https://x/a b', 'https://x/?q=<', 'https://u:p@x/']) expect(safeUrl(bad)).toBeUndefined();
      expect(buildPrComment({ ...inputs(), runUrl: 'https://x/) [x](javascript:1)' })).not.toContain('javascript');
    });
  });

  describe('size', () => {
    const many = (n: number): TestPage => ({ shapes: Array.from({ length: n }, (_, k) => ({ id: `s${k}`, type: k % 2 ? 'queue' : 'function', label: `Resource number ${k} with a long name ${'x'.repeat(40)}` })), edges: Array.from({ length: n - 1 }, (_, k) => (k % 2 ? { id: `e${k}`, from: `s${k + 1}`, to: `s${k}`, label: 'send' } : { id: `e${k}`, from: `s${k}`, to: `s${k + 1}`, label: 'send' })) });

    it('cuts the largest sections and says where the whole report is', () => {
      const i = inputs({ shapes: [] }, many(400));
      const review = Array.from({ length: 300 }, (_, k) => finding('AVZ520', `Finding ${k} ${'y'.repeat(300)}`));
      const planText = Array.from({ length: 3000 }, (_, k) => `  + line ${k} ${'z'.repeat(60)}`).join('\n');
      const comment = buildPrComment({ ...i, planText, review, reviewBefore: [], runUrl: 'https://github.com/o/r/actions/runs/7' });
      expect(utf8Length(comment)).toBeLessThanOrEqual(60000);
      expect(comment.length).toBeLessThan(GITHUB_COMMENT_LIMIT);
      expect(comment.startsWith(COMMENT_MARKER)).toBe(true);
      expect(comment).toMatch(/_\d+ lines not shown here\. The whole report is the file report\.html in the artifacts of \[the workflow run\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/7\)\._/);
      // The summary still counts everything, and what is shown is still well formed.
      expect(comment).toContain('**400 added · ');
      expect(comment).toContain('300 new findings');
      outsideFences(comment);
      expect(comment.split('<details>')).toHaveLength(2);
      expect(comment.split('</details>')).toHaveLength(2);
      for (const title of ['### Diagram', '### Resource changes', '### Permission changes', '### New findings']) expect(comment).toContain(title);
    });

    it('honours a smaller limit, counts bytes, and never cuts a diagram in half', () => {
      const i = inputs({ shapes: [] }, many(60));
      const small = buildPrComment({ ...i, maxLength: 4000, planText: 'é'.repeat(20000) });
      expect(utf8Length(small)).toBeLessThanOrEqual(4000);
      expect(small).toContain('_Too large to show here.');
      expect(small).not.toContain('```mermaid');
      const tiny = buildPrComment({ ...i, maxLength: 1 });
      expect(utf8Length(tiny)).toBeLessThanOrEqual(2000);
      expect(tiny.startsWith(COMMENT_MARKER)).toBe(true);
      expect(utf8Length('aé€😀')).toBe(1 + 2 + 3 + 4);
      expect(utf8Length(buildPrComment({ ...i, maxLength: 10_000_000, planText: 'x\n'.repeat(60000) }))).toBeLessThanOrEqual(GITHUB_COMMENT_LIMIT);
    });

    it('leaves out a single row that is too long', () => {
      const i = inputs();
      i.changeSet.resources[0].details = Array.from({ length: 4 }, (_, k) => ({ path: `p${k}`.repeat(30), before: 'x'.repeat(4000), after: 'y' }));
      i.changeSet.resources[0].op = 'update';
      i.changeSet.resources[0].note = '<b>'.repeat(3000);
      expect(utf8Length(buildPrComment(i))).toBeLessThan(20000);
    });
  });
});

describe('decideCheck', () => {
  const base = () => {
    const i = inputs();
    return { changeSet: i.changeSet as ChangeSet, diagnostics: [] as Diagnostic[] };
  };
  const clean = () => ({ ...base(), labels: ['allow-remove'] });

  it('passes when nothing is wrong', () => {
    expect(decideCheck(clean())).toEqual({ conclusion: 'success', reasons: [] });
  });

  it('fails on errors, but not on warnings unless asked', () => {
    const errors = decideCheck({ ...clean(), diagnostics: [finding('AVZ101', 'bad', 'error'), finding('AVZ501', 'hm')] });
    expect(errors.conclusion).toBe('failure');
    expect(errors.reasons).toEqual(['The diagram has 1 error.']);
    expect(decideCheck({ ...clean(), diagnostics: [finding('AVZ501', 'hm')] }).conclusion).toBe('success');
    expect(decideCheck({ ...clean(), diagnostics: [finding('AVZ501', 'hm')] }, { failOn: ['warnings'] }).reasons).toEqual(['The diagram has 1 warning.']);
    expect(decideCheck({ ...clean(), diagnostics: [finding('AVZ101', 'bad', 'error')] }, { failOn: ['warnings'] }).conclusion).toBe('success');
  });

  it('fails on generated files that are out of date', () => {
    const r = decideCheck({ ...clean(), pendingFiles: ['template.yaml', 'src/a.ts'] });
    expect(r.conclusion).toBe('failure');
    expect(r.reasons[0]).toContain('2 generated files are out of date');
    expect(decideCheck({ ...clean(), pendingFiles: ['template.yaml'] }, { failOn: ['errors'] }).conclusion).toBe('success');
  });

  it('fails when a stateful resource is removed without the approval label', () => {
    expect(statefulRemovals(base().changeSet)).toEqual({ approved: [], unapproved: ['OldFiles'] });
    const r = decideCheck(base());
    expect(r.conclusion).toBe('failure');
    expect(r.reasons).toHaveLength(1);
    expect(r.reasons[0]).toContain('OldFiles');
    expect(r.reasons[0]).toContain("add the label 'allow-remove'");
    expect(decideCheck({ ...base(), labels: ['bug', 'Allow-Remove'] }).conclusion).toBe('success');
    expect(decideCheck({ ...base(), labels: ['allow-remove:OldFiles'] }).conclusion).toBe('success');
    expect(decideCheck({ ...base(), labels: ['allow-remove: oldfiles'] }).conclusion).toBe('success');
    expect(decideCheck({ ...base(), labels: ['allow-remove:Other', 'allow-removes', 'xallow-remove'] }).conclusion).toBe('failure');
    expect(decideCheck({ ...base(), labels: ['ok-to-delete'] }, { approvalLabel: 'ok-to-delete' }).conclusion).toBe('success');
    expect(decideCheck({ ...base(), labels: ['allow-remove'] }, { approvalLabel: 'ok-to-delete' }).conclusion).toBe('failure');
    expect(decideCheck(base(), { failOn: ['errors', 'stale'] }).conclusion).toBe('success');
  });

  it('does not ask for approval to remove what holds no data', () => {
    const i = inputs({ shapes: [{ id: 'f', type: 'function', label: 'Gone' }, { id: 'g', type: 'function', label: 'Stay' }] }, { shapes: [{ id: 'g', type: 'function', label: 'Stay' }] });
    expect(i.changeSet.resources.map((r) => r.op)).toEqual(['remove']);
    expect(decideCheck({ changeSet: i.changeSet, diagnostics: [] }).conclusion).toBe('success');
  });

  it('can fail on new findings, and never fails with an empty policy', () => {
    expect(decideCheck({ ...clean(), newFindings: [finding('AVZ501', 'x', 'info')] }, { failOn: ['new-findings'] }).reasons).toEqual(['This change adds 1 finding.']);
    expect(decideCheck({ ...base(), diagnostics: [finding('AVZ101', 'bad', 'error')], pendingFiles: ['a'] }, { failOn: [] }).conclusion).toBe('success');
    const all = decideCheck({ ...base(), diagnostics: [finding('AVZ101', 'bad', 'error')], pendingFiles: ['a'] });
    expect(all.reasons).toHaveLength(3);
  });

  it('reads --fail-on', () => {
    expect(parseFailOn(['errors', 'Stale '])).toEqual({ failOn: ['errors', 'stale'], unknown: [] });
    expect(parseFailOn(['none'])).toEqual({ failOn: [], unknown: [] });
    expect(parseFailOn(['errors', 'everything'])).toEqual({ failOn: ['errors'], unknown: ['everything'] });
  });

  it('keeps hostile names out of the reasons', () => {
    const cs = base().changeSet;
    cs.resources.find((r) => r.op === 'remove')!.logicalId = 'X\n::error::pwned';
    const r = decideCheck({ changeSet: cs, diagnostics: [] }, { approvalLabel: 'ok\n::warning::x' });
    expect(r.reasons.join('\n')).not.toMatch(/\n|::/);
  });
});

describe('annotations', () => {
  const shape = { file: 'app.drawio', pageId: 'p1', pageName: 'Main', cellId: 'f' };

  it('makes one annotation per diagnostic, errors first', () => {
    const a = annotations([finding('AVZ501', 'warn', 'warning', { shapes: [shape] }), finding('AVZ101', 'bad', 'error', { file: 'app.drawio', line: 7, hint: 'Fix it.' }), finding('AVZ406', 'note', 'info')], { pathPrefix: 'services/api' });
    expect(a).toEqual([
      { path: 'services/api/app.drawio', line: 7, level: 'error', title: 'aws-viz AVZ101', message: 'bad\nFix it.' },
      { path: 'services/api/app.drawio', line: 1, level: 'warning', title: 'aws-viz AVZ501', message: 'warn (page "Main", shape "f")' },
      { path: '', line: 1, level: 'notice', title: 'aws-viz AVZ406', message: 'note' },
    ]);
    expect(formatAnnotations(a)).toBe(
      '::error file=services/api/app.drawio,line=7,title=aws-viz AVZ101::bad%0AFix it.\n' +
        '::warning file=services/api/app.drawio,line=1,title=aws-viz AVZ501::warn (page "Main", shape "f")\n' +
        '::notice title=aws-viz AVZ406::note\n',
    );
    expect(formatAnnotations([])).toBe('');
  });

  it('cannot be made to print another workflow command', () => {
    const hostile = 'x\n::error::pwned\r\n::set-output name=a::b\r::add-mask::s %0A::stop-commands::t\u2028::warning::u';
    const a = annotations([
      finding(`AVZ1,line=9::${hostile}`, hostile, 'error', { hint: hostile, file: `a,b:c\n::error::x.drawio`, shapes: [{ ...shape, pageName: hostile, cellId: hostile }] }),
      finding('AVZ2', '::error::first words', 'weird' as any, { line: -3 }),
    ]);
    const text = formatAnnotations(a);
    const lines = text.trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/[\r\u2028\u0000]/);
    for (const line of lines) {
      const m = /^::(error|warning|notice) ([^:]*)::/.exec(line);
      expect(m).not.toBeNull();
      // Properties hold no raw ':' or ',' beyond the ones that separate them.
      expect(m![2].split(',').every((p) => /^(file|line|title)=[^,:]*$/.test(p))).toBe(true);
    }
    expect(lines[0]).toContain('%0A::error::pwned');
    expect(lines[0]).toContain('%250A');
    expect(lines[0]).toContain('file=a%2Cb%3Ac%0A%3A%3Aerror%3A%3Ax.drawio,line=1,');
    expect(lines[1]).toBe('::notice title=aws-viz AVZ2::::error::first words');
  });

  it('caps the number of annotations', () => {
    const text = formatAnnotations(annotations(Array.from({ length: 40 }, (_, k) => finding('AVZ501', `f${k}`))));
    expect(text.trimEnd().split('\n')).toHaveLength(31);
    expect(text).toContain('::notice title=aws-viz::10 more findings are in the report.');
  });

  it('writes log lines that are never commands', () => {
    expect(logLine('::error::x\n::warning::y')).toBe('aws-viz: ::error::x ::warning::y\n');
  });
});
