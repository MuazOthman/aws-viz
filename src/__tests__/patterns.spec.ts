import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { XMLValidator } from 'fast-xml-parser';
import { formatPatterns, getPattern, listPatterns, Pattern, PATTERNS } from '../core/patterns/index.js';
import { isEmptyPlan } from '../core/plan.js';
import { parseStyle } from '../core/parser/drawio.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { memoryProject } from '../testing.js';

const FOLDER = path.join(import.meta.dirname, '..', '..', 'Sample Files', 'patterns');
const hasCfnLint = spawnSync('cfn-lint', ['--version'], { encoding: 'utf-8' }).status === 0;
const lintIt = hasCfnLint ? it : it.skip;

describe('the pattern library', () => {
  it('has the patterns of the plan, each with a name, a title and a description', () => {
    expect(PATTERNS.map((p) => p.name)).toEqual(['http-api', 'queue-worker', 'fan-out', 'event-driven', 'image-resize', 'websocket-chat', 'scheduled-job', 'stream-processor']);
    for (const p of PATTERNS) {
      expect(p.name).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(p.title.length).toBeGreaterThan(3);
      expect(p.description.length).toBeGreaterThan(40);
      expect(p.description.endsWith('.')).toBe(true);
    }
    expect(listPatterns().map((p) => p.name)).toEqual([...PATTERNS.map((p) => p.name)].sort());
    expect(getPattern('http-api')).toBe(PATTERNS[0]);
    expect(getPattern(' HTTP-API ')).toBe(PATTERNS[0]);
    expect(getPattern('nope')).toBeUndefined();
    expect(getPattern('constructor')).toBeUndefined();
    expect(formatPatterns().split('\n').filter(Boolean)).toHaveLength(PATTERNS.length);
  });

  it('is embedded in the package with the same text as the files in Sample Files/patterns', () => {
    if (process.env['UPDATE_PATTERN_FILES'] === '1') for (const p of PATTERNS) fs.writeFileSync(path.join(FOLDER, `${p.name}.drawio`), p.diagram);
    expect(fs.readdirSync(FOLDER).sort()).toEqual(PATTERNS.map((p) => `${p.name}.drawio`).sort());
    // If this fails after changing a pattern, run the tests once with UPDATE_PATTERN_FILES=1.
    for (const p of PATTERNS) expect([p.name, fs.readFileSync(path.join(FOLDER, `${p.name}.drawio`), 'utf-8') === p.diagram]).toEqual([p.name, true]);
  });

  describe.each(PATTERNS.map((p) => [p.name, p] as [string, Pattern]))('%s', (_name, pattern) => {
    const project = memoryProject({ 'architecture.drawio': pattern.diagram }, undefined, defaultCatalog(), 'architecture.drawio');
    const first = project.generate();

    it('is a tidy draw.io file drawn with real AWS shapes', () => {
      expect(XMLValidator.validate(pattern.diagram)).toBe(true);
      expect(pattern.diagram.startsWith('<mxfile ')).toBe(true);
      const styles = [...pattern.diagram.matchAll(/style="([^"]*)" parent="1" vertex="1"/g)].map((m) => parseStyle(m[1].replace(/&quot;/g, '"')));
      expect(styles.length).toBe(first.model.stats.shapes);
      for (const style of styles) {
        expect(style['shape']).toMatch(/^mxgraph\.aws4\./);
        expect(style['fillColor']).toMatch(/^#[0-9A-F]{6}$/i);
        expect(style['verticalLabelPosition']).toBe('bottom');
      }
      // No two shapes share a place, and all sit on the grid.
      const places = first.model.resources.flatMap((r) => r.shapes.map((s) => `${s.bounds!.x},${s.bounds!.y}`));
      expect(new Set(places).size).toBe(places.length);
      for (const r of first.model.resources) for (const s of r.shapes) expect([(s.bounds!.x - 40) % 180, (s.bounds!.y - 40) % 150]).toEqual([0, 0]);
    });

    it('plans with no errors and no warnings, and uses every shape and arrow', () => {
      expect(first.changeSet.diagnostics.filter((d) => d.severity !== 'info').map((d) => `${d.code} ${d.message}`)).toEqual([]);
      expect(first.blocked).toBe(false);
      expect(first.changeSet.conflicts).toEqual([]);
      expect(first.model.unused).toEqual([]);
      expect(first.model.resources.length).toBe(first.model.stats.shapes);
      expect(first.model.connections.length).toBe(first.model.stats.arrows);
      // Nothing is given more access than its arrows say: every arrow to data is labelled.
      expect(first.changeSet.diagnostics.filter((d) => d.code === 'AVZ306')).toEqual([]);
      expect(project.files['template.yaml']).toContain('AWS::Serverless::Function');
    });

    it('changes nothing when planned a second time', () => {
      const second = project.plan();
      expect(second.changeSet.files).toEqual([]);
      expect(isEmptyPlan(second)).toBe(true);
      expect(second.changeSet.resources).toEqual([]);
    });

    lintIt('generates a template cfn-lint accepts', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-pattern-'));
      try {
        const file = path.join(dir, 'template.yaml');
        fs.writeFileSync(file, project.files['template.yaml']);
        const r = spawnSync('cfn-lint', [file], { encoding: 'utf-8' });
        expect(`${r.stdout}${r.stderr}`.trim()).toBe('');
        expect(r.status).toBe(0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('draws what each description says', () => {
    const planOf = (name: string) => memoryProject({ 'a.drawio': getPattern(name)!.diagram }, undefined, defaultCatalog(), 'a.drawio').generate();
    const template = (name: string) => {
      const project = memoryProject({ 'a.drawio': getPattern(name)!.diagram }, undefined, defaultCatalog(), 'a.drawio');
      project.generate();
      return project.files['template.yaml'];
    };
    const kinds = (name: string) => planOf(name).model.resources.map((r) => r.kind.split('.').pop()).sort().join(' ');
    expect(kinds('http-api')).toBe('client endpoint endpoint endpoint function function function table');
    expect(kinds('queue-worker')).toBe('endpoint function function queue table');
    expect(kinds('fan-out')).toBe('endpoint function function function queue queue topic');
    expect(kinds('event-driven')).toBe('bus endpoint function function function queue');
    expect(kinds('image-resize')).toBe('bucket client function table');
    expect(kinds('websocket-chat')).toBe('client endpoint function function function function queue table');
    expect(kinds('scheduled-job')).toBe('bucket function schedule table');
    expect(kinds('stream-processor')).toBe('bucket endpoint function function table');

    const queueWorker = template('queue-worker');
    expect(queueWorker).toContain('OrdersQueueDLQ');
    expect(queueWorker).toContain('ReportBatchItemFailures');
    const fanOut = template('fan-out');
    expect(fanOut.match(/Type: AWS::SNS::Subscription/g)).toHaveLength(2);
    expect(fanOut.match(/FilterPolicy:/g)).toHaveLength(2);
    const eventDriven = template('event-driven');
    expect(eventDriven.match(/Type: EventBridgeRule/g)).toHaveLength(2);
    expect(eventDriven.match(/DeadLetterConfig:/g)).toHaveLength(2);
    expect(eventDriven).toContain('events:PutEvents');

    // The worked example: the bucket starts the function, and the function writes to the same bucket.
    const resize = planOf('image-resize');
    expect(resize.changeSet.diagnostics.map((d) => [d.code, d.severity])).toEqual([['AVZ303', 'info']]);
    const trigger = resize.model.connections.find((c) => c.intent === 'trigger')!;
    expect(trigger.options).toMatchObject({ via: 'eventbridge', prefix: 'in/' });
    const imageTemplate = template('image-resize');
    expect(imageTemplate).toContain('EventBridgeEnabled: true');
    expect(imageTemplate).not.toContain('Type: S3\n');
    const grants = resize.model.connections.flatMap((c) => c.grants).map((g) => `${g.actions.join('+')} ${g.scope ?? ''}`.trim());
    expect(grants).toEqual(expect.arrayContaining(['s3:GetObject in/*', 's3:PutObject out/*']));

    const chat = template('websocket-chat');
    for (const route of ['$connect', '$disconnect', 'sendMessage']) expect(chat).toContain(`RouteKey: ${route}`);
    expect(chat).toContain('execute-api:ManageConnections');
    expect(template('scheduled-job')).toContain('cron(0 2 * * ? *)');
    const stream = template('stream-processor');
    expect(stream).toContain('StreamViewType: NEW_AND_OLD_IMAGES');
    expect(stream).toContain('Type: DynamoDB');
  });
});
