import { formatChangeSet } from '../core/format.js';
import { drawio, memoryProject } from '../testing.js';

const ARN = 'arn:aws:sns:us-east-1:123456789012:alerts';
const app = (topic: Record<string, string> = {}, arrow = true, worker: Record<string, string> = {}) =>
  drawio({
    shapes: [{ id: 'f', type: 'function', label: 'Worker', props: worker }, { id: 't', type: 'topic', label: 'Alerts', x: 300, props: topic }, { id: 'q', type: 'queue', label: 'Jobs', x: 600 }],
    edges: [{ id: 'a', from: 'f', to: 't' }, ...(arrow ? [{ id: 'b', from: 't', to: 'q' }] : [])],
  });
const project = (target: string) => {
  const p = memoryProject({ 'app.drawio': app() }, { version: 1, target });
  p.generate();
  return p;
};

describe('a run that never removes (watch --write), when a drawn shape stops creating its resource', () => {
  test.each(['cdk', 'terraform'])('is refused for %s, as when the shape is deleted', (target) => {
    const p = project(target);
    p.files['app.drawio'] = app({ external: ARN });
    const before = { ...p.files };
    const refused = p.generate({ noRemove: true });
    expect(refused.blocked).toBe(true);
    expect(refused.changeSet.diagnostics.filter((d) => d.code === 'AVZ403').map((d) => d.message)).toContain("'Alerts' (AWS::SNS::Topic) would be removed from the generated files, because the diagram no longer creates it. This run never removes resources.");
    expect(p.files).toEqual(before);
    // An ordinary run may do it.
    expect(p.generate().blocked).toBe(false);
    expect(p.generate({ noRemove: true })).toMatchObject({ blocked: false, changeSet: { files: [] } });
  });

  test.each(['cdk', 'terraform'])('is refused for %s when an arrow that made a resource is gone, and allowed when nothing goes', (target) => {
    const p = project(target);
    p.files['app.drawio'] = app({}, true, { memory: '512' });
    expect(p.plan({ noRemove: true }).blocked).toBe(false);
    p.files['app.drawio'] = app({}, false);
    expect(p.plan({ noRemove: true }).blocked).toBe(true);
    expect(p.plan().blocked).toBe(false);
  });

  test('keeps the resource with SAM', () => {
    const p = project('sam');
    p.files['app.drawio'] = app({ external: ARN });
    expect(p.generate({ noRemove: true }).blocked).toBe(false);
    expect(p.files['template.yaml']).toContain('AWS::SNS::Topic\n');
  });

  test.each([['cdk', false], ['terraform', false], ['sam', true]])('the plan for %s names template.yaml only if that is written: %s', (target, named) => {
    const p = project(target);
    p.files['app.drawio'] = app({ external: ARN });
    const plan = p.plan();
    const text = formatChangeSet(plan.changeSet, plan.model);
    expect(text).toContain('Alerts');
    expect(/removed from (the )?template/.test(text)).toBe(named);
  });
});
