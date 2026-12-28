import { emitYaml, readYaml } from '../core/yaml/cfn.js';
import { applyEdits, Edit, emitNew } from '../core/yaml/edit.js';
import { drawio, memoryProject } from '../testing.js';

const run = (text: string, ...edits: Edit[]) => applyEdits(text, edits);

describe('comments at the end of a block', () => {
  const template = `Resources:
  Get:
    Type: F
    Properties:
      Variables:
        A: 1
        LOG: x
        # LOG_LEVEL: debug

  # --- the table ---
  Table:
    Type: T

# --- outputs ---
Outputs:
  Url:
    Value: u
`;
  test('adding after it', () => {
    expect(run(template, { op: 'set', path: ['Resources', 'Get', 'Properties', 'MemorySize'], value: 512 })).toBe(
      template.replace('# LOG_LEVEL: debug\n', '# LOG_LEVEL: debug\n      MemorySize: 512\n'),
    );
  });
  test('removing its neighbour, or the block around it', () => {
    expect(run(template, { op: 'delete', path: ['Resources', 'Get', 'Properties', 'Variables', 'LOG'] })).toBe(template.replace('        LOG: x\n', ''));
    const without = run(template, { op: 'delete', path: ['Resources', 'Get', 'Properties', 'Variables'] });
    expect(without).toContain('Properties: {}\n');
    expect(without).toContain('      # LOG_LEVEL: debug\n');
    expect(run(template, { op: 'delete', path: ['Resources', 'Get'] })).toBe(template.replace(/ {2}Get:[\s\S]*debug\n/, ''));
  });
  test('headings before the next section stay', () => {
    const last = template.replace(/\n {2}# --- the table[\s\S]*Type: T\n/, '');
    expect(run(last, { op: 'delete', path: ['Resources', 'Get', 'Properties', 'Variables', 'LOG'] })).toBe(last.replace('        LOG: x\n', ''));
    expect(run(last, { op: 'delete', path: ['Resources', 'Get'] })).toBe('Resources: {}\n\n# --- outputs ---\nOutputs:\n  Url:\n    Value: u\n');
  });
  test('in lists, also when the list starts in the column of its key', () => {
    const list = 'P:\n  - a\n  # after a\nQ: 1\n';
    expect(run(list, { op: 'add', path: ['P'], value: 'b' })).toBe('P:\n  - a\n  # after a\n  - b\nQ: 1\n');
    expect(run('X:\n  P:\n  - a\n  # about Q\n  Q: 1\n', { op: 'add', path: ['X', 'P'], value: 'b' })).toBe('X:\n  P:\n  - a\n  - b\n  # about Q\n  Q: 1\n');
    expect(run('P:\n  - a\n  - b\n  # after b\nQ: 1\n', { op: 'remove', path: ['P'], value: 'b' })).toBe(list.replace('after a', 'after b'));
  });
  test('the only item of a list, with a comment in it', () => {
    expect(run('P: # mine\n  - A: 01 # a\nQ: 1\n', { op: 'remove', path: ['P'], value: { A: 1 } })).toBe('P: [] # mine\nQ: 1\n');
  });
  test('a key without a value, with a comment beside it', () => {
    expect(run('A:   # why\nB: 1\n', { op: 'set', path: ['A'], value: 2 })).toBe('A: 2   # why\nB: 1\n');
  });

  test('generate goes on', () => {
    const shapes = (memory: string) => drawio({ shapes: [{ id: 'f', type: 'function', label: 'Get', props: { memory, 'env.AB': 'x' } }] });
    const project = memoryProject({ 'app.drawio': shapes('128') });
    project.generate();
    project.files['template.yaml'] = project.files['template.yaml'].replace(/^( +)AB: x\n/m, '$&$1# LOG_LEVEL: debug\n');
    project.files['app.drawio'] = shapes('512');
    expect(project.generate().blocked).toBe(false);
    expect(project.files['template.yaml']).toMatch(/# LOG_LEVEL: debug\n[\s\S]*MemorySize: 512|MemorySize: 512[\s\S]*# LOG_LEVEL: debug\n/);
  });
});

describe('maps and lists in braces keep the text of the other entries', () => {
  const vars = 'V: { ACCOUNT_ID: 012345678901, PIXEL: 12345678901234567, MODE: 0644 } # end\n';
  test('adding, changing and removing in a map', () => {
    const added = run(vars, { op: 'set', path: ['V', 'Table'], value: { Ref: 'Orders' } });
    expect(added).toBe(vars.replace(' } #', ', Table: !Ref Orders } #'));
    expect(run(added, { op: 'delete', path: ['V', 'Table'] })).toBe(vars);
    expect(run(vars, { op: 'delete', path: ['V', 'ACCOUNT_ID'] })).toBe(vars.replace('ACCOUNT_ID: 012345678901, ', ''));
    expect(run(vars, { op: 'set', path: ['V', 'PIXEL'], value: 'a, b' })).toBe(vars.replace('12345678901234567', '"a, b"'));
    expect(run('V: { A: 1 }\n', { op: 'delete', path: ['V', 'A'] })).toBe('V: {}\n');
  });
  test('comments and lines', () => {
    const text = 'V: {\n  A: 012, # a\n  B: 2 # b\n}\n';
    expect(run(text, { op: 'delete', path: ['V', 'A'] })).toBe('V: {\n   # a\n  B: 2 # b\n}\n');
    expect(run(text, { op: 'set', path: ['V', 'C'], value: 3 })).toBe('V: {\n  A: 012, # a\n  B: 2, C: 3 # b\n}\n');
    expect(run(text, { op: 'delete', path: ['V', 'B'] })).toBe('V: {\n  A: 012, # a\n   # b\n}\n');
    expect(run('V: {\n  "A": 012\n}\n', { op: 'set', path: ['V', 'B'], value: 3 })).toBe('V: {\n  "A": 012,\n  B: 3\n}\n');
  });
  test('nested, lists, and values that need quotes', () => {
    expect(run('V: { A: { B: 01 }, E: {} }\n', { op: 'set', path: ['V', 'A', 'C', 'D'], value: 'x' }, { op: 'set', path: ['V', 'E', 'F'], value: 1 })).toBe('V: { A: { B: 01, C: { D: x } }, E: { F: 1 } }\n');
    const list = run('P: [ !Ref A, 01 ]\n', { op: 'add', path: ['P'], value: { 'Fn::Sub': '${A}: b' } });
    expect(list).toBe('P: [ !Ref A, 01, !Sub "${A}: b" ]\n');
    expect(run(list, { op: 'remove', path: ['P'], value: { Ref: 'A' } })).toBe('P: [ 01, !Sub "${A}: b" ]\n');
    const odd = { a: 'yes', b: '', c: '#x', d: '1', e: null, f: [true, { 'Fn::ImportValue': { 'Fn::Sub': 'x-${y}' } }], 'g h': 'l\n2', NO: 'a: b' };
    expect(readYaml(run('V: { z: 1 }\n', { op: 'set', path: ['V', 'odd'], value: odd })).value).toEqual({ V: { z: 1, odd } });
  });
  test('a template written as JSON', () => {
    const json = '{\n  "Resources": {\n    "A": { "Type": "T" }\n  }\n}\n';
    const next = run(json, { op: 'set', path: ['Resources', 'B'], value: { Type: 'U' } });
    expect(next).toContain('"A": { "Type": "T" },\n    B: { Type: U }\n');
  });
});

test('a single value becomes the first item of a list, with its text', () => {
  expect(run('P: 012 # x\nQ: 1\n', { op: 'add', path: ['P'], value: 'b' })).toBe('P:\n  - 012 # x\n  - b\nQ: 1\n');
  expect(run('P: !Sub |\n  text\nQ: 1\n', { op: 'add', path: ['P'], value: 'b' })).toBe('P:\n  - !Sub |\n    text\n  - b\nQ: 1\n');
  expect(run('P:\n  A: 01\n\n  B: 2 # b\nQ: 1\n', { op: 'add', path: ['P'], value: 'b' })).toBe('P:\n  - A: 01\n\n    B: 2 # b\n  - b\nQ: 1\n');
  expect(run('V: { P: 01 }\n', { op: 'add', path: ['V', 'P'], value: 'b' })).toBe('V: { P: [01, b] }\n');
});

describe('what is written can be read', () => {
  const nested = { 'Fn::ImportValue': { 'Fn::Sub': '${EnvironmentName}-VpcId' } };
  test('nested functions use the long form outside', () => {
    expect(emitYaml({ VPC: nested })).toBe('VPC:\n  Fn::ImportValue: !Sub ${EnvironmentName}-VpcId\n');
    for (const value of [nested, { 'Fn::Base64': nested }, { 'Fn::Join': ['-', [nested, { Ref: 'A' }]] }, [nested, { a: nested }]]) {
      const read = readYaml(emitYaml({ x: value }));
      expect(read.errors).toEqual([]);
      expect(read.value).toEqual({ x: value });
    }
  });
  test('in a project', () => {
    const project = memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'f', type: 'function', label: 'Get' }] }) }, { legacy: { additionalGlobalEnvironmentVariables: { VPC: nested } } });
    expect(project.generate().blocked).toBe(false);
    expect(project.plan().changeSet.files).toEqual([]);
    expect(project.plan().blocked).toBe(false);
  });
  test('a new template is read back before it is written', () => {
    expect(() => emitNew({ a: 'x' })).not.toThrow();
    expect(() => emitNew({ x: { Ref: 'A', 'Fn::GetAtt': 'A.B' }, y: { 'Fn::GetAtt': 'A.B' } })).not.toThrow();
    expect(() => emitNew({ n: Number.NaN })).toThrow(/new template/);
  });
  test('keys that YAML 1.1 reads as true or false are quoted', () => {
    expect(emitYaml({ NO: 1, no: 2, on: 3, dev: 4 })).toBe('"NO": 1\n"no": 2\n"on": 3\ndev: 4\n');
  });
});
