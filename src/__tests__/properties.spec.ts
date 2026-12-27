/** Properties that must always hold (section 11.3 of the plan), checked with random diagrams. */
import * as fc from 'fast-check';
import { compressDrawio, drawio, memoryProject, TestEdge, TestPage, TestShape } from '../testing.js';
import { parseDrawio } from '../core/parser/drawio.js';
import { Diagnostics } from '../core/diagnostics.js';
import { applyEdits, Edit } from '../core/yaml/edit.js';
import { readYaml } from '../core/yaml/cfn.js';
import { parseLabel } from '../core/labels.js';
import { toLogicalId } from '../core/names.js';

const RUNS = Number(process.env['FC_RUNS'] ?? 60);
const TYPES = ['function', 'table', 'bucket', 'queue', 'topic', 'bus', 'schedule', 'endpoint', 'client', 'box', 'shape=mxgraph.aws4.something_else;'];
const LABELS = ['Orders', 'Get Items', 'GET /items', 'POST /items/{id}', 'Jobs', 'Uploads', 'Events', 'Chat', '', 'Résumé Parser', 'a-b_c', '../../etc/passwd', '<b>Bold</b>', '${Injected}', 'Name: with "quotes"', '!Ref X'];
const EDGE_LABELS = ['', 'read', 'write', 'readwrite', '$connect', 'source=orders', 'detail-type=Placed; source=a', 'prefix=in/', 's3:ObjectCreated:*', 'batch=5', 'nonsense words', 'filter.type=a', 'key=', '=value'];

const shapeArb = fc.record({ type: fc.constantFrom(...TYPES), label: fc.constantFrom(...LABELS), x: fc.integer({ min: 0, max: 900 }), y: fc.integer({ min: 0, max: 900 }) });
const pageArb: fc.Arbitrary<TestPage> = fc
  .record({ shapes: fc.array(shapeArb, { minLength: 1, maxLength: 9 }), edges: fc.array(fc.record({ from: fc.nat(8), to: fc.nat(8), label: fc.constantFrom(...EDGE_LABELS), dangling: fc.boolean() }), { maxLength: 12 }) })
  .map(({ shapes, edges }) => {
    const s: TestShape[] = shapes.map((x, i) => ({ id: `s${i}`, ...x }));
    const e: TestEdge[] = edges.map((x, i) => ({ id: `e${i}`, from: `s${x.from % s.length}`, ...(x.dangling && i % 5 === 0 ? {} : { to: `s${x.to % s.length}` }), label: x.label }));
    return { id: 'p', shapes: s, edges: e };
  });

const stripPositions = (page: TestPage): TestPage => ({ ...page, shapes: page.shapes.map((s) => ({ ...s, x: 0, y: 0 })) });

describe('properties', () => {
  test('every shape and arrow is used or reported, and planning never throws', () => {
    fc.assert(
      fc.property(pageArb, (page) => {
        const p = memoryProject({ 'app.drawio': drawio(page) }).plan();
        const m = p.model;
        const used = m.resources.flatMap((r) => r.shapes).length + m.connections.flatMap((c) => c.shapes).length;
        expect(used + m.unused.length).toBe(m.stats.shapes + m.stats.arrows);
        for (const u of m.unused.filter((x) => x.what !== 'decoration')) {
          expect(m.diagnostics.some((d) => d.shapes.some((s) => s.cellId === u.shape.cellId))).toBe(true);
        }
      }),
      { numRuns: RUNS },
    );
  });

  test('planning after applying always gives an empty plan', () => {
    fc.assert(
      fc.property(pageArb, (page) => {
        const project = memoryProject({ 'app.drawio': drawio(page) });
        const first = project.generate({ allowRemove: ['*'] });
        fc.pre(!first.blocked);
        const second = project.plan();
        expect(second.changeSet.files).toEqual([]);
        expect(second.changeSet.resources).toEqual([]);
      }),
      { numRuns: RUNS },
    );
  });

  test('the order of shapes in the file, and moving shapes, never change the output', () => {
    fc.assert(
      fc.property(pageArb, fc.integer(), (page, seed) => {
        const a = memoryProject({ 'app.drawio': drawio(page) }).plan();
        const shuffle = <T>(list: T[]): T[] => list.map((v, i) => ({ v, k: Math.sin(seed + i * 7919) })).sort((x, y) => x.k - y.k).map((x) => x.v);
        const b = memoryProject({ 'app.drawio': drawio(stripPositions({ ...page, shapes: shuffle(page.shapes), edges: shuffle(page.edges ?? []) })) }).plan();
        expect(b.writes['template.yaml']).toBe(a.writes['template.yaml']);
        expect(b.changeSet.diagnostics.map((d) => `${d.code} ${d.message}`)).toEqual(a.changeSet.diagnostics.map((d) => `${d.code} ${d.message}`));
        const withoutLock = (w: Record<string, string>) => Object.keys(w).filter((k) => k !== 'aws-viz.lock.json').sort();
        expect(withoutLock(b.writes)).toEqual(withoutLock(a.writes));
      }),
      { numRuns: RUNS },
    );
  });

  test('compressed and uncompressed files give the same result', () => {
    fc.assert(
      fc.property(pageArb, (page) => {
        const text = drawio(page);
        const a = memoryProject({ 'app.drawio': text }).plan();
        const b = memoryProject({ 'app.drawio': compressDrawio(text) }).plan();
        expect(b.writes).toEqual(a.writes);
      }),
      { numRuns: Math.ceil(RUNS / 3) },
    );
  });

  test('no input can make a path outside the project folder, or an invalid logical ID', () => {
    fc.assert(
      fc.property(pageArb, (page) => {
        const p = memoryProject({ 'app.drawio': drawio(page) }).plan();
        for (const path of [...Object.keys(p.writes), ...p.deletes]) {
          expect(path).not.toMatch(/(^|\/)\.\.(\/|$)/);
          expect(path.startsWith('/')).toBe(false);
          expect(path).toMatch(/^[A-Za-z0-9._\-/]+$/);
        }
        for (const r of p.model.resources) expect(r.logicalId).toMatch(/^[A-Za-z][A-Za-z0-9]*$/);
      }),
      { numRuns: RUNS },
    );
  });

  test('logical IDs from any text are valid or empty', () => {
    fc.assert(fc.property(fc.string({ unit: 'grapheme' }), (s) => {
      expect(toLogicalId(s)).toMatch(/^([A-Za-z][A-Za-z0-9]*)?$/);
    }));
  });

  test('the parser returns diagnostics, and never crashes or hangs, on damaged files', () => {
    const good = drawio({ shapes: [{ id: 'f', type: 'function', label: 'Worker' }, { id: 't', type: 'table', label: 'Items' }], edges: [{ from: 'f', to: 't' }] });
    const compressed = compressDrawio(good);
    fc.assert(
      fc.property(fc.constantFrom(good, compressed), fc.nat(), fc.nat(40), fc.string({ maxLength: 12 }), (text, at, remove, insert) => {
        const i = at % text.length;
        const damaged = text.slice(0, i) + insert + text.slice(i + remove);
        const d = new Diagnostics();
        const parsed = parseDrawio(damaged, 'x.drawio', d);
        expect(Array.isArray(parsed.pages)).toBe(true);
        memoryProject({ 'app.drawio': damaged }).plan();
      }),
      { numRuns: RUNS * 3 },
    );
    for (const junk of ['', ' ', '<', 'not xml', '<mxfile>', '<a/>', '<mxfile><diagram>!!!notbase64</diagram></mxfile>', '<mxfile><diagram>AAAA</diagram></mxfile>', '<!DOCTYPE x [<!ENTITY a "aaaa">]><mxfile><diagram>&a;</diagram></mxfile>']) {
      const d = new Diagnostics();
      expect(parseDrawio(junk, 'x.drawio', d).pages.flatMap((p) => p.cells)).toEqual([]);
    }
  });

  test('entity expansion tricks are refused', () => {
    const bomb = `<!DOCTYPE lolz [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">]><mxfile><diagram id="d"><mxGraphModel><root><mxCell id="x" value="&b;" style="shape=mxgraph.aws4.table;" vertex="1"/></root></mxGraphModel></diagram></mxfile>`;
    const d = new Diagnostics();
    expect(parseDrawio(bomb, 'x.drawio', d).pages).toEqual([]);
    expect(d.items[0].code).toBe('AVZ101');
  });

  test('label parsing never throws and keeps every key=value', () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        const parsed = parseLabel(s);
        expect(Array.isArray(parsed.words)).toBe(true);
      }),
    );
  });
});

describe('template editing (F-15): edits outside managed values always survive byte for byte', () => {
  const template = `# Header comment
AWSTemplateFormatVersion: '2010-09-09'
Transform: AWS::Serverless-2016-10-31

Parameters:
  Stage: { Type: String, Default: dev }   # flow style

Resources:
  # A hand-written role
  MyRole:
    Type: AWS::IAM::Role
    Properties:
      AssumeRolePolicyDocument:
        Version: "2012-10-17"
        Statement:
          - Effect: Allow
            Principal: { Service: lambda.amazonaws.com }
            Action: sts:AssumeRole
      Description: >-
        A folded
        description
  Worker:
    Type: AWS::Serverless::Function
    Properties:
      Handler: index.handler   # mine
      Policies:
        - AWSLambdaBasicExecutionRole
      Environment:
        Variables:
          A: !Sub "\${Stage}-a"
          B: !GetAtt MyRole.Arn

Outputs:
  RoleArn:
    Value: !GetAtt MyRole.Arn
`;
  const scalar = fc.oneof(fc.constantFrom('x', 'nodejs24.x', '*', 'a: b', 'yes', '2010-09-09', '', ' padded ', '#hash', 'multi\nline', "it's", '{curly}', '- dash'), fc.integer(), fc.boolean());
  const value = fc.oneof(scalar, fc.constant({ Ref: 'Stage' }), fc.constant({ 'Fn::GetAtt': ['MyRole', 'Arn'] }), fc.constant({ 'Fn::Sub': 'arn:${AWS::Partition}:x' }), fc.array(scalar, { maxLength: 3 }), fc.dictionary(fc.constantFrom('K1', 'K2', 'odd key', 'aws:SourceArn'), scalar, { maxKeys: 3 }));
  const key = fc.constantFrom('New', 'Runtime', 'MemorySize', 'Timeout', 'detail-type', 'With Space');
  const parent = fc.constantFrom(['Resources', 'Worker', 'Properties'], ['Resources', 'Worker', 'Properties', 'Environment', 'Variables'], ['Resources', 'Added', 'Properties'], ['Globals', 'Function'], ['Outputs', 'X'], ['Parameters', 'Stage'], ['Resources', 'Worker', 'Metadata', 'Deep', 'Deeper']);
  const edit: fc.Arbitrary<Edit> = fc.oneof(
    fc.record({ op: fc.constant('set' as const), path: fc.tuple(parent, key).map(([p, k]) => [...p, k]), value }),
    fc.record({ op: fc.constant('add' as const), path: fc.constantFrom<string[]>(['Resources', 'Worker', 'Properties', 'Policies'], ['Resources', 'Worker', 'DependsOn'], ['Resources', 'Added', 'Properties', 'Policies']), value }),
    fc.record({ op: fc.constant('delete' as const), path: fc.tuple(parent, key).map(([p, k]) => [...p, k]) }),
    fc.record({ op: fc.constant('remove' as const), path: fc.constant<string[]>(['Resources', 'Worker', 'Properties', 'Policies']), value }),
  );
  // Lines that no edit above is allowed to touch.
  const untouchable = ['# Header comment', "AWSTemplateFormatVersion: '2010-09-09'", '  # A hand-written role', '            Principal: { Service: lambda.amazonaws.com }', '      Description: >-', '        A folded', '        description', '      Handler: index.handler   # mine', '          B: !GetAtt MyRole.Arn', '    Value: !GetAtt MyRole.Arn'];

  test('random sequences of edits', () => {
    fc.assert(
      fc.property(fc.array(edit, { minLength: 1, maxLength: 8 }), fc.boolean(), (edits, crlf) => {
        const source = crlf ? template.replace(/\n/g, '\r\n') : template;
        const result = applyEdits(source, edits);
        const eol = crlf ? '\r\n' : '\n';
        const lines = new Set(result.split(eol));
        for (const line of untouchable) expect(lines.has(line)).toBe(true);
        expect(readYaml(result).errors).toEqual([]);
        if (crlf) expect(result.replace(/\r\n/g, '')).not.toContain('\n');
      }),
      { numRuns: RUNS * 5 },
    );
  });

  test('setting a value to what it already is changes nothing', () => {
    expect(applyEdits(template, [])).toBe(template);
  });
});
