import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { drawio, memoryProject, TestPage } from '../testing';
import { readYaml } from '../core/yaml/cfn';

const stack = (id: string, label: string, x: number) => ({ id, type: 'box', label, props: { 'aws-viz.kind': 'stack' }, x, y: 0, width: 300, height: 400 });
const page = (): TestPage => ({
  shapes: [
    stack('s1', 'Orders', 0),
    stack('s2', 'Billing', 400),
    { id: 'e', type: 'endpoint', label: 'POST /orders', x: 800, y: 0 },
    { id: 'f', type: 'function', label: 'Place Order', parent: 's1' },
    { id: 't', type: 'table', label: 'Orders Table', parent: 's1' },
    { id: 'q', type: 'queue', label: 'Invoices', parent: 's2', props: { dlq: 'true' } },
    { id: 'w', type: 'function', label: 'Send Invoice', parent: 's2' },
    { id: 'top', type: 'topic', label: 'Alerts', x: 800, y: 200 },
  ],
  edges: [
    { id: 'a1', from: 'e', to: 'f' },
    { id: 'a2', from: 'f', to: 't', label: 'write' },
    { id: 'a3', from: 'f', to: 'q' },
    { id: 'a4', from: 'q', to: 'w' },
    { id: 'a5', from: 'w', to: 'top' },
  ],
});
const yaml = (text: string) => readYaml(text).value as any;

describe('nested stacks (E-09)', () => {
  const project = memoryProject({ 'app.drawio': drawio(page()) });
  const plan = project.generate();

  test('each stack box gets its own template, and the parent refers to it', () => {
    expect(plan.blocked).toBe(false);
    const root = yaml(project.files['template.yaml']);
    expect(Object.keys(root.Resources).sort()).toEqual(['Alerts', 'BillingStack', 'OrdersStack']);
    expect(root.Resources.OrdersStack).toMatchObject({ Type: 'AWS::Serverless::Application', Properties: { Location: './template.Orders.yaml' } });
    const orders = yaml(project.files['template.Orders.yaml']);
    expect(Object.keys(orders.Resources).sort()).toEqual(['HttpApiResource', 'OrdersTable', 'PlaceOrder']);
    const billing = yaml(project.files['template.Billing.yaml']);
    expect(Object.keys(billing.Resources).sort()).toEqual(['Invoices', 'InvoicesDLQ', 'SendInvoice']);
  });

  test('arrows that cross a boundary become parameters and outputs', () => {
    const root = yaml(project.files['template.yaml']);
    const orders = yaml(project.files['template.Orders.yaml']);
    const billing = yaml(project.files['template.Billing.yaml']);
    // Place Order (Orders) sends to Invoices (Billing).
    expect(orders.Parameters.Invoices).toEqual({ Type: 'String' });
    expect(orders.Resources.PlaceOrder.Properties.Environment.Variables.InvoicesQueueUrl).toEqual({ Ref: 'Invoices' });
    expect(billing.Outputs.Invoices).toEqual({ Value: { Ref: 'Invoices' } });
    expect(root.Resources.OrdersStack.Properties.Parameters.Invoices).toEqual({ 'Fn::GetAtt': ['BillingStack', 'Outputs.Invoices'] });
    expect(root.Resources.OrdersStack.Properties.Parameters.InvoicesArn).toEqual({ 'Fn::GetAtt': ['BillingStack', 'Outputs.InvoicesArn'] });
    // Send Invoice (Billing) publishes to Alerts (parent).
    expect(root.Resources.BillingStack.Properties.Parameters.Alerts).toEqual({ Ref: 'Alerts' });
    expect(billing.Resources.SendInvoice.Properties.Environment.Variables.AlertsTopicArn).toEqual({ Ref: 'Alerts' });
    // The environment name is passed down.
    expect(root.Resources.BillingStack.Properties.Parameters.EnvironmentName).toEqual({ Ref: 'EnvironmentName' });
    expect(billing.Parameters.EnvironmentName.Type).toBe('String');
  });

  test('two stacks that need each other are an error', () => {
    // Orders already sends to the Billing queue; now Billing also reads the Orders table.
    const p = memoryProject({ 'app.drawio': drawio({ ...page(), edges: [...page().edges!, { id: 'a6', from: 'w', to: 't', label: 'read' }] }) }).plan();
    expect(p.changeSet.diagnostics.find((d) => d.code === 'AVZ213')?.message).toContain('each use something from the other');
  });

  test('a second run changes nothing, and hand edits in a nested template are kept', () => {
    expect(project.plan().changeSet.files).toEqual([]);
    project.files['template.Billing.yaml'] = project.files['template.Billing.yaml'].replace('Resources:\n', 'Resources:\n  # billing team owns this\n');
    project.files['app.drawio'] = drawio({ ...page(), edges: [...page().edges!, { id: 'a7', from: 'w', to: 'q' }] });
    const p = project.generate();
    expect(p.blocked).toBe(false);
    expect(project.files['template.Billing.yaml']).toContain('# billing team owns this');
    expect(project.files['template.Billing.yaml']).toContain('InvoicesQueueUrl');
  });

  test('moving a table into another stack needs confirmation', () => {
    const moved = page();
    moved.shapes.find((s) => s.id === 't')!.parent = 's2';
    const other = memoryProject({ ...project.files, 'app.drawio': drawio(moved) });
    const p = other.plan();
    expect(p.changeSet.diagnostics.find((d) => d.code === 'AVZ404')?.message).toContain('would move from template.Orders.yaml to template.Billing.yaml');
    expect(other.plan({ allowRemove: ['OrdersTable'] }).changeSet.diagnostics.some((d) => d.code === 'AVZ404')).toBe(false);
  });

  test('removing a stack box moves its resources back and deletes its template', () => {
    const flat = page();
    flat.shapes = flat.shapes.filter((s) => s.id !== 's2').map((s) => (s.parent === 's2' ? { ...s, parent: undefined } : s)) as typeof flat.shapes;
    const other = memoryProject({ ...project.files, 'app.drawio': drawio(flat) });
    const p = other.generate({ allowRemove: ['*'] });
    expect(p.blocked).toBe(false);
    expect(other.files['template.Billing.yaml']).toBeUndefined();
    expect(Object.keys(yaml(other.files['template.yaml']).Resources)).toEqual(expect.arrayContaining(['Invoices', 'SendInvoice']));
  });

  test('HTTP routes split across stacks are refused with an explanation', () => {
    const bad = page();
    bad.shapes.push({ id: 'e2', type: 'endpoint', label: 'GET /invoices', x: 800, y: 300 });
    bad.edges!.push({ id: 'b1', from: 'e2', to: 'w' });
    const p = memoryProject({ 'app.drawio': drawio(bad) }).plan();
    expect(p.changeSet.diagnostics.find((d) => d.code === 'AVZ213')?.message).toContain('HTTP');
  });

  test('every template passes cfn-lint', () => {
    if (spawnSync('cfn-lint', ['--version']).error) return;
    const fresh = memoryProject({ 'app.drawio': drawio(page()) });
    fresh.generate();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-viz-stacks-'));
    try {
      for (const f of Object.keys(fresh.files).filter((x) => /^template.*\.yaml$/.test(x))) fs.writeFileSync(path.join(dir, f), fresh.files[f]);
      const r = spawnSync('cfn-lint', ['--format', 'parseable', ...Object.keys(fresh.files).filter((x) => /^template.*\.yaml$/.test(x)).map((f) => path.join(dir, f))], { encoding: 'utf-8' });
      expect(r.stdout.split('\n').filter((l) => /:E\d{4}:/.test(l))).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
