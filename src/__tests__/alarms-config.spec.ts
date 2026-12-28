import { drawio, memoryProject } from '../testing.js';
import { readYaml } from '../core/yaml/cfn.js';

const diagram = drawio({
  shapes: [{ id: 'q', type: 'queue', label: 'Jobs', props: { dlq: 'true' } }, { id: 'f', type: 'function', label: 'Worker', props: { 'alarm.errors': '5', 'alarm.throttles': 'off' } }],
  edges: [{ from: 'q', to: 'f' }],
});

test('alarms are added only when the config asks, and follow shape properties (T-13)', () => {
  const off = memoryProject({ 'app.drawio': diagram });
  expect(off.generate().blocked).toBe(false);
  expect(off.files['template.yaml']).not.toContain('AWS::CloudWatch::Alarm');

  const on = memoryProject({ 'app.drawio': diagram }, { version: 1, alarms: true, alarmTopic: 'arn:aws:sns:us-east-1:111122223333:ops' });
  expect(on.generate().blocked).toBe(false);
  const resources = (readYaml(on.files['template.yaml']).value as any).Resources as Record<string, any>;
  const alarms = Object.entries(resources).filter(([, r]) => r.Type === 'AWS::CloudWatch::Alarm');
  expect(alarms.length).toBeGreaterThanOrEqual(3);
  const errors = alarms.find(([, r]) => r.Properties.MetricName === 'Errors')![1];
  expect(errors.Properties.Threshold).toBe(5);
  expect(errors.Properties.AlarmActions).toEqual(['arn:aws:sns:us-east-1:111122223333:ops']);
  expect(alarms.some(([, r]) => r.Properties.MetricName === 'Throttles')).toBe(false);
  expect(Object.values(resources).some((r) => r.Type === 'AWS::CloudWatch::Dashboard')).toBe(true);
  expect(on.plan().changeSet.files).toEqual([]);
  // Removing the function removes its alarms with it.
  on.files['app.drawio'] = drawio({ shapes: [{ id: 'q', type: 'queue', label: 'Jobs', props: { dlq: 'true' } }] });
  on.generate();
  expect(on.files['template.yaml']).not.toContain('Errors');
});
