import { checkSwitch } from '../core/emit/cdk/index.js';

const table = (extra: Record<string, unknown> = {}) => ({ Type: 'AWS::DynamoDB::Table', DeletionPolicy: 'Retain', Properties: { KeySchema: [{ AttributeName: 'PK', KeyType: 'HASH' }], BillingMode: 'PAY_PER_REQUEST', ...extra } });
const fn = { Type: 'AWS::Lambda::Function', Properties: { Handler: 'a.Handler' } };

test('nothing is replaced when every logical ID and type is the same', () => {
  const r = checkSwitch({ Resources: { Orders: table(), Get: fn } }, { Resources: { Orders: table(), Get: { ...fn, Properties: { Handler: 'index.Handler' } }, CDKMetadata: { Type: 'AWS::CDK::Metadata' } } });
  expect(r.blocked).toBe(false);
  expect(r.replaced).toEqual([]);
  expect(r.added).toEqual([]);
  expect(r.kept).toEqual(['Get', 'Orders']);
  expect(r.message).toBe('Switching to CDK replaces nothing: every resource keeps its logical ID and type.');
});

test('a table that would get a new logical ID stops the switch, with the reason', () => {
  const r = checkSwitch({ Resources: { Orders: table(), Get: fn } }, { Resources: { OrdersTable1A2B3C: table(), Get: fn } });
  expect(r.blocked).toBe(true);
  expect(r.replaced).toEqual([{ logicalId: 'Orders', type: 'AWS::DynamoDB::Table', stateful: true, reason: 'removed' }]);
  expect(r.added).toEqual([{ logicalId: 'OrdersTable1A2B3C', type: 'AWS::DynamoDB::Table', stateful: true, reason: 'added' }]);
  expect(r.message).toContain('Orders (AWS::DynamoDB::Table; removed)');
  expect(r.message).toContain('Nothing was changed.');
});

test('a helper resource under a new name is reported but does not stop the switch', () => {
  const permission = { Type: 'AWS::Lambda::Permission', Properties: {} };
  const r = checkSwitch({ Resources: { Orders: table(), GetApiPermission: permission } }, { Resources: { Orders: table(), GetAllowInvoke9F: permission } });
  expect(r.blocked).toBe(false);
  expect(r.replaced).toEqual([{ logicalId: 'GetApiPermission', type: 'AWS::Lambda::Permission', stateful: false, reason: 'removed' }]);
  expect(r.message).toContain('keeps every resource that holds data');
});

test('a changed type or a changed key under the same logical ID is a replacement', () => {
  const typed = checkSwitch({ Resources: { Jobs: { Type: 'AWS::SQS::Queue' } } }, { Resources: { Jobs: { Type: 'AWS::SNS::Topic' } } });
  expect(typed.replaced).toEqual([{ logicalId: 'Jobs', type: 'AWS::SQS::Queue', stateful: true, reason: 'type-changed', newType: 'AWS::SNS::Topic' }]);
  expect(typed.blocked).toBe(true);
  const keyed = checkSwitch({ Resources: { Orders: table() } }, { Resources: { Orders: table({ KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }] }) } });
  expect(keyed.blocked).toBe(true);
  expect(keyed.replaced[0].reason).toBe("KeySchema can't be changed in place");
  const named = checkSwitch({ Resources: { Jobs: { Type: 'AWS::SQS::Queue', Properties: {} } } }, { Resources: { Jobs: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'jobs' } } } });
  expect(named.blocked).toBe(true);
});

test('the same value written with another intrinsic function is not a change', () => {
  const sam = { Resources: { Shop: { Type: 'AWS::Events::EventBus', Properties: { Name: { 'Fn::Sub': '${EnvironmentName}-Shop' } } } } };
  const cdk = { Resources: { Shop: { Type: 'AWS::Events::EventBus', Properties: { Name: { 'Fn::Join': ['', [{ Ref: 'EnvironmentName' }, '-Shop']] } } } } };
  expect(checkSwitch(sam, cdk).replaced).toEqual([]);
});

test('risks that are not replacements are listed: lost retention, and an API that gets a new address', () => {
  const kept = checkSwitch({ Resources: { Orders: table() } }, { Resources: { Orders: { ...table(), DeletionPolicy: 'Delete' } } });
  expect(kept.blocked).toBe(false);
  expect(kept.risks).toEqual(['Orders (AWS::DynamoDB::Table) is kept on deletion in the SAM template but not in the CDK template.']);
  const api = checkSwitch({ Resources: { Api: { Type: 'AWS::ApiGatewayV2::Api', Properties: { Body: {} } } } }, { Resources: { Api: { Type: 'AWS::ApiGatewayV2::Api', Properties: { ProtocolType: 'HTTP' } } } });
  expect(api.blocked).toBe(false);
  expect(api.replaced.map((r) => r.logicalId)).toEqual(['Api']);
  expect(api.risks[0]).toContain('the address of the API changes');
});

test('more types can be declared stateful', () => {
  const sam = { Resources: { Flow: { Type: 'AWS::StepFunctions::StateMachine' } } };
  expect(checkSwitch(sam, { Resources: {} }).blocked).toBe(false);
  expect(checkSwitch(sam, { Resources: {} }, { statefulTypes: ['AWS::StepFunctions::StateMachine'] }).blocked).toBe(true);
});
