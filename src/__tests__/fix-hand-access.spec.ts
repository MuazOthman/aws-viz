import { normaliseConfig } from '../core/config.js';
import { defaultCatalog } from '../core/kinds/index.js';
import { accessByHand, permissionDiff, review, templatesForReview } from '../core/review/index.js';
import { emitYaml, readYaml } from '../core/yaml/cfn.js';
import { drawio, memoryProject, TestPage } from '../testing.js';

const page: TestPage = { shapes: [{ id: 'f', type: 'function', label: 'Worker' }, { id: 'q', type: 'queue', label: 'Jobs' }, { id: 's', type: 'schedule', label: 'Tick', props: { expression: 'rate(1 hour)' } }], edges: [{ from: 'f', to: 'q' }, { from: 's', to: 'q' }] };
const allow = (Action: string, Resource: unknown = '*') => ({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action, Resource }] });
const trust = { AssumeRolePolicyDocument: allow('sts:AssumeRole') };

/** The findings and the permission rows for a template with these resources added, or changed by a function. */
function withEdit(edit: Record<string, unknown> | ((resources: Record<string, any>) => void)) {
  const project = memoryProject({ 'app.drawio': drawio(page) });
  project.generate();
  const template = readYaml(project.files['template.yaml']).value as { Resources: Record<string, any> };
  if (typeof edit === 'function') edit(template.Resources);
  else Object.assign(template.Resources, edit);
  project.files['template.yaml'] = emitYaml(template);
  const p = project.plan();
  const config = normaliseConfig(undefined);
  const templates = templatesForReview(p, config, (f) => project.files[f]);
  const findings = review({ model: p.model, config, catalog: defaultCatalog(), ...templates }).filter((d) => ['AVZ510', 'AVZ525'].includes(d.code));
  const { added } = permissionDiff(p.model, p.model, { before: [], after: accessByHand(p.model, templates.template, templates.currentTemplate) });
  return { findings: findings.map((d) => `${d.code} ${d.message}`), rows: added.map((r) => `${r.risk} ${r.principalId}: ${r.actions.join(',')} (${r.scope})`) };
}

test('nothing is found in a template as it was generated, with the roles aws-viz writes', () => {
  expect(withEdit({})).toEqual({ findings: [], rows: [] });
});

test.each<[string, unknown]>([['ManagedPolicy', undefined], ['Policy', [{ Ref: 'WorkerRole' }]]])('a separate %s that is given to a function of the diagram', (type, Roles) => {
  const { findings, rows } = withEdit((r) => {
    r.Extra = { Type: `AWS::IAM::${type}`, Properties: { PolicyDocument: allow('s3:*'), ...(Roles ? { Roles } : {}) } };
    if (!Roles) r.Worker.Properties.Policies.push({ Ref: 'Extra' });
  });
  expect(findings).toEqual([expect.stringMatching(/^AVZ510 'Worker' .*: s3:\* \(from Extra\)\.$/)]);
  expect(rows).toEqual(['high Worker: s3:* (by hand in the template, from Extra)']);
});

test('a role of its own, with everything that is attached to it', () => {
  const { findings, rows } = withEdit((r) => {
    r.Worker.Properties.Role = { 'Fn::GetAtt': ['Boss', 'Arn'] };
    r.Boss = { Type: 'AWS::IAM::Role', Properties: { ...trust, ManagedPolicyArns: ['arn:aws:iam::aws:policy/AdministratorAccess'], Policies: [{ PolicyName: 'x', PolicyDocument: allow('dynamodb:GetItem', 'arn:aws:dynamodb:eu-west-1:1:table/Other') }] } };
    r.More = { Type: 'AWS::IAM::RolePolicy', Properties: { RoleName: { Ref: 'Boss' }, PolicyName: 'y', PolicyDocument: allow('sns:Publish') } };
  });
  expect(findings).toHaveLength(1);
  for (const text of ["AVZ510 'Worker'", 'AdministratorAccess (from Boss)', 'dynamodb:GetItem (from Boss)', 'sns:Publish (from More)']) expect(findings[0]).toContain(text);
  expect(rows).toHaveLength(3);
});

test('a role that is only named', () => {
  const { findings, rows } = withEdit((r) => (r.Worker.Properties.Role = 'arn:aws:iam::123456789012:role/admin'));
  expect(findings[0]).toContain('the role arn:aws:iam::123456789012:role/admin');
  expect(rows[0]).toMatch(/^high Worker: policy of the role arn:aws:iam::123456789012:role\/admin/);
});

test('a function that is only in the template, and a role nothing uses', () => {
  const { findings, rows } = withEdit({
    Hidden: { Type: 'AWS::Serverless::Function', Properties: { Policies: ['AdministratorAccess'] } },
    Spare: { Type: 'AWS::IAM::Role', Properties: { ...trust, Policies: [{ PolicyName: 'x', PolicyDocument: allow('sqs:*') }] } },
    Plain: { Type: 'AWS::Serverless::Function', Properties: {} },
  });
  expect(findings).toEqual([expect.stringMatching(/^AVZ525 'Hidden' .*AdministratorAccess/), expect.stringMatching(/^AVZ525 'Spare' .*sqs:\*/)]);
  expect(rows.sort()).toEqual([expect.stringMatching(/^high Hidden: policy AdministratorAccess/), expect.stringMatching(/^high Spare: sqs:\*/)]);
});

test('more access in a role that aws-viz writes', () => {
  const { findings } = withEdit((r) => {
    const [id] = Object.keys(r).filter((x) => r[x].Type === 'AWS::IAM::Role');
    r[id].Properties.Policies.push({ PolicyName: 'x', PolicyDocument: allow('kms:Decrypt') });
  });
  expect(findings).toEqual([expect.stringMatching(/^AVZ525 .*kms:Decrypt/)]);
});
