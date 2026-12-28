import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ROOT = path.join(import.meta.dirname, '..', '..');
const prices = await import(new URL('../../scripts/update-prices.js', import.meta.url).href);

describe('scripts/check-output.js', () => {
  let dir: string;
  beforeEach(() => {
    // The script finds the build and the samples next to itself, so a copy can run with stand-ins for both.
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-check-output-')));
    for (const d of ['scripts', 'dist', 'Sample Files', 'bin']) fs.mkdirSync(path.join(dir, d));
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    fs.copyFileSync(path.join(ROOT, 'scripts/check-output.js'), path.join(dir, 'scripts/check-output.js'));
    fs.writeFileSync(path.join(dir, 'Sample Files/a.drawio'), '');
    fs.writeFileSync(
      path.join(dir, 'dist/index.js'),
      `export const planProject = () => ({ blocked: false, template: {}, model: { resources: [], connections: [] }, changeSet: { files: [] } });
       export const applyPlan = () => {};
       export const loadConfig = () => ({ config: {} });
       export const defaultCatalog = () => ({});`,
    );
    fs.writeFileSync(path.join(dir, 'bin/python3'), '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (lint: string) => {
    fs.writeFileSync(path.join(dir, 'bin/cfn-lint'), `#!/bin/sh\n[ "$1" = --version ] && exit 0\n${lint}\n`, { mode: 0o755 });
    const r = spawnSync(process.execPath, ['scripts/check-output.js', '--skip-project'], { cwd: dir, encoding: 'utf-8', env: { ...process.env, PATH: `${dir}/bin${path.delimiter}${process.env.PATH}` } });
    return { code: r.status, out: r.stdout + r.stderr };
  };

  // The stand-ins are shell scripts.
  test.skipIf(process.platform === 'win32')('fails when cfn-lint crashes, and when it finds an error', () => {
    expect(run('exit 0')).toMatchObject({ code: 0, out: expect.stringContaining('All 1 samples pass.') });
    const crashed = run('echo "Traceback (most recent call last):" >&2; exit 1');
    expect(crashed.code).toBe(1);
    expect(crashed.out).toContain('cfn-lint did not finish (exit code 1)');
    expect(crashed.out).toContain('Traceback');
    expect(run('kill -9 $$')).toMatchObject({ code: 1, out: expect.stringContaining('it was stopped') });
    expect(run('echo "t.yaml:1:1:1:1:E3002:bad"; exit 2')).toMatchObject({ code: 1, out: expect.stringContaining('cfn-lint errors') });
    // Only errors may change the exit code: a sample with a warning still passes.
    expect(run('case "$*" in *"--non-zero-exit-code error"*) exit 0;; *) exit 4;; esac').code).toBe(0);
  });
});

describe('scripts/update-prices.js', () => {
  const file = fs.readFileSync(path.join(ROOT, 'src/core/cost/prices.generated.ts'), 'utf-8').replace(/\r\n/g, '\n');
  const read = () => JSON.parse(file.slice(file.indexOf(' = {') + 3, file.lastIndexOf('};') + 1));
  const same = (change: (data: any) => void) => {
    const data = read();
    change(data);
    return prices.sameExceptDates(file, data);
  };

  it('writes nothing when only the versions and dates of the price lists are new', () => {
    expect(prices.render(read())).toBe(file);
    expect(same(() => {})).toBe(true);
    expect(
      same((d) => {
        d.date = '2030-01-01';
        for (const o of Object.values<any>(d.offers)) Object.assign(o, { version: '20300101000000', publicationDate: '2030-01-01' });
      }),
    ).toBe(true);
  });

  it('never leaves out a real change', () => {
    const lambda = (d: any) => d.regions['us-east-1'].lambda;
    expect(same((d) => (lambda(d).request.usd *= 1.0000001))).toBe(false);
    expect(same((d) => (lambda(d).request.unit = 'Million requests'))).toBe(false);
    expect(same((d) => (lambda(d).request.sku = 'OTHER'))).toBe(false);
    expect(same((d) => delete lambda(d).requestArm)).toBe(false);
    expect(same((d) => delete d.regions['eu-west-1'])).toBe(false);
    expect(same((d) => (d.offers.New = { version: '1', publicationDate: '2030-01-01', url: 'x' }))).toBe(false);
    // Together with new dates as well.
    expect(same((d) => ((d.date = '2030-01-01'), (lambda(d).gbSecond.usd += 1)))).toBe(false);
    for (const text of ['', 'export {};', file.replace('"usd"', 'usd'), file.replace('Do not edit', 'Edit')]) expect(prices.sameExceptDates(text, read())).toBe(false);
  });
});
