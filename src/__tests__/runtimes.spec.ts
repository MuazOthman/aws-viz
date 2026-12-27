import { DEFAULT_RUNTIME, RUNTIME_END_OF_LIFE } from '../core/config.js';
import { PYTHON_RUNTIME } from '../core/emit/versions.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { RUNTIME_REFERENCE_DATE, runtimeState } from '../core/kinds/aws/serverless.js';
import { drawio, memoryProject } from '../testing.js';

const catalog = defaultCatalog();
const ISO = /^\d{4}-\d{2}-\d{2}$/;

describe('the runtime table', () => {
  test('has valid dates, and the runtimes in use today', () => {
    for (const { supportEnds, creationBlocked } of Object.values(RUNTIME_END_OF_LIFE)) {
      expect(supportEnds).toMatch(ISO);
      expect(creationBlocked).toMatch(ISO);
    }
    for (const runtime of ['nodejs26.x', 'python3.14', 'python3.15', 'java21', 'java25', 'dotnet10', 'ruby4.0', 'provided.al2023']) expect(RUNTIME_END_OF_LIFE).toHaveProperty([runtime]);
  });

  test('the default runtimes are supported for more than a year', () => {
    for (const runtime of [DEFAULT_RUNTIME, PYTHON_RUNTIME]) {
      expect(RUNTIME_END_OF_LIFE).toHaveProperty([runtime]);
      expect(runtimeState(runtime, catalog)).toBeUndefined();
    }
  });
});

describe('what is said about a runtime', () => {
  // nodejs22.x: support ends on 2027-05-30, and new functions are blocked from 2027-07-29.
  test.each([
    ['2026-05-29', undefined, undefined],
    ['2026-05-30', 'soon', 'which Lambda retires on 2027-05-30'],
    ['2027-05-29', 'soon', 'which Lambda retires on 2027-05-30'],
    ['2027-05-30', 'unsupported', "which Lambda stopped supporting on 2027-05-30. From 2027-07-29, new functions can't be created on it"],
    ['2027-07-28', 'unsupported', "which Lambda stopped supporting on 2027-05-30. From 2027-07-29, new functions can't be created on it"],
    ['2027-07-29', 'blocked', "which Lambda retired on 2027-05-30. New functions can't be created on it"],
  ])('nodejs22.x on %s: %s', (today, state, text) => {
    expect(runtimeState('nodejs22.x', catalog, today)).toEqual(state === undefined ? undefined : { state, text });
  });

  test('a runtime without known dates is not reported', () => {
    expect(runtimeState('nodejs99.x', catalog)).toBeUndefined();
  });

  const report = (runtime: string) =>
    memoryProject({ 'app.drawio': drawio({ shapes: [{ id: 'f', type: 'function', label: 'Work', props: { runtime } }], edges: [] }) })
      .plan()
      .changeSet.diagnostics.filter((d) => d.code === 'AVZ210')
      .map((d) => [d.message, d.hint !== undefined]);

  test('AVZ210 on a shape, judged against the date of the release', () => {
    expect(RUNTIME_REFERENCE_DATE).toMatch(ISO);
    expect(report('nodejs24.x')).toEqual([]);
    expect(report('java25')).toEqual([]);
    expect(report('nodejs22.x')).toEqual([["'Work' uses nodejs22.x, which Lambda retires on 2027-05-30.", false]]);
    expect(report('nodejs20.x')).toEqual([["'Work' uses nodejs20.x, which Lambda stopped supporting on 2026-04-30. From 2027-07-29, new functions can't be created on it.", true]]);
    expect(report('nodejs14.x')).toEqual([["'Work' uses nodejs14.x, which Lambda retired on 2023-12-04. New functions can't be created on it.", true]]);
  });
});
