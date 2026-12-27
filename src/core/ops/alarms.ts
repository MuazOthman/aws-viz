/** CloudWatch alarms and one dashboard for a model, as CloudFormation resources (data, not YAML). */
import type { Config } from '../config.js';
import type { Catalog } from '../kinds/registry.js';
import { DEFAULT_TIMEOUT, FUNCTION, QUEUE } from '../kinds/aws/helpers.js';
import type { AppModel, Resource } from '../model.js';
import { parseDuration } from '../settings.js';
import { compareStrings, isPlainObject } from '../util.js';

export interface AlarmOptions {
  /** ARN of an SNS topic that is told when an alarm starts or stops. Text, or an intrinsic such as `{ Ref: 'Alerts' }`. */
  topicArn?: string | Record<string, unknown>;
  /** Timeout in seconds of a function that sets none. Default 29: pass the project's default when it has one. */
  defaultTimeout?: number;
  /** Leave out the dashboard. */
  dashboard?: boolean;
}

/**
 * Thresholds a shape can set, read from `resource.settings.alarm`: a map written on the shape as
 * `alarm.errors=5`. A value of `off` leaves that alarm out. A value that cannot be read is ignored and
 * the default is used.
 */
export const ALARM_SETTINGS = {
  [FUNCTION]: {
    errors: 'Failed runs in 5 minutes that set the alarm off. Default 1.',
    throttles: 'Throttled runs in 5 minutes that set the alarm off. Default 1.',
    duration: 'Run time (p99) that sets the alarm off: a time such as 20s, or a share of the timeout such as 80%. Default 80%.',
  },
  [QUEUE]: {
    age: 'Age of the oldest message that sets the alarm off, such as 10m. Default 10m.',
    dlq: 'Messages in the dead-letter queue above which the alarm goes off. Default 0.',
  },
} as const;

export const ALARM_DEFAULTS = { errors: 1, throttles: 1, durationShare: 0.8, ageSeconds: 600, dlqMessages: 0, periodSeconds: 300 } as const;

/** The alarms a project asks for in its config, with its defaults. None when `alarms` is off. */
export function configuredAlarms(model: AppModel, catalog: Catalog, config: Config): AlarmResource[] {
  if (!config.alarms) return [];
  const set = config.defaults[FUNCTION]?.['timeout'];
  const timeout = typeof set === 'string' ? parseDuration(set) : set;
  return alarmResources(model, catalog, { ...(typeof timeout === 'number' ? { defaultTimeout: timeout } : {}), ...(config.alarmTopic ? { topicArn: config.alarmTopic } : {}) });
}

/** CloudWatch refuses a dashboard with more widgets. */
const MAX_WIDGETS = 500;

export interface AlarmResource {
  logicalId: string;
  /** Resource.id of the function or queue it watches. Undefined for the dashboard. */
  ownerId?: string;
  body: { Type: string; Properties: Record<string, unknown> };
}

type Setting = { off: true } | { value: number; share?: boolean } | undefined;

function setting(r: Resource, name: string, kind: 'count' | 'duration' | 'durationOrShare'): Setting {
  const map = r.settings['alarm'];
  if (!isPlainObject(map) || !(name in map)) return undefined;
  const raw = map[name];
  const text = String(raw).trim().toLowerCase();
  if (raw === false || ['off', 'false', 'no', 'none'].includes(text)) return { off: true };
  if (kind === 'count') {
    const n = Number(text);
    return text !== '' && Number.isFinite(n) && n >= 0 ? { value: n } : undefined;
  }
  if (kind === 'durationOrShare') {
    const share = /^(\d+(?:\.\d+)?)\s*%$/.exec(text);
    if (share) {
      const p = Number(share[1]) / 100;
      return p > 0 && p <= 1 ? { value: p, share: true } : undefined;
    }
  }
  const seconds = parseDuration(text);
  return seconds !== undefined && seconds > 0 ? { value: seconds } : undefined;
}

const isLogicalId = (id: string) => /^[A-Za-z][A-Za-z0-9]{0,254}$/.test(id);
const external = (r: Resource) => Boolean(r.settings['external']);

/**
 * The alarms and the dashboard as a list, with the model resource each belongs to.
 *
 * - Each function: `<Id>ErrorsAlarm`, `<Id>ThrottlesAlarm`, and `<Id>DurationAlarm` (p99 over 80% of its timeout).
 * - Each queue that is not a dead-letter queue: `<Id>AgeAlarm` on the age of the oldest message.
 * - Each dead-letter queue: `<Id>MessagesAlarm`, which goes off as soon as a message is in it. That is
 *   `<Id>DLQ` for a queue with `dlq=true`, and any queue named by a `dlq=<name>` of a queue or an arrow.
 * - One `OperationsDashboard` with a row of graphs per function and per queue.
 *
 * Names in the output are logical IDs only. Labels never get into it, so nothing from a diagram can
 * change the meaning of the `Fn::Sub` that carries the dashboard.
 */
export function alarmResources(model: AppModel, catalog: Catalog, options: AlarmOptions = {}): AlarmResource[] {
  const out: AlarmResource[] = [];
  const taken = new Set(model.resources.map((r) => r.logicalId));
  const unique = (wanted: string): string => {
    let id = wanted;
    for (let n = 2; taken.has(id); n++) id = `${wanted}${n}`;
    taken.add(id);
    return id;
  };
  const actions = options.topicArn !== undefined && options.topicArn !== '' ? { AlarmActions: [options.topicArn], OKActions: [options.topicArn] } : {};
  const fallbackTimeout = typeof options.defaultTimeout === 'number' && options.defaultTimeout > 0 ? options.defaultTimeout : DEFAULT_TIMEOUT;
  const usable = (r: Resource) => !external(r) && isLogicalId(r.logicalId) && catalog.kind(r.kind) !== undefined;
  const sorted = [...model.resources].filter(usable).sort((a, b) => compareStrings(a.logicalId, b.logicalId) || compareStrings(a.id, b.id));
  const functions = sorted.filter((r) => r.kind === FUNCTION);
  const queues = sorted.filter((r) => r.kind === QUEUE);

  const alarm = (owner: Resource, logicalId: string, description: string, properties: Record<string, unknown>) => {
    out.push({
      logicalId: unique(logicalId),
      ownerId: owner.id,
      body: { Type: 'AWS::CloudWatch::Alarm', Properties: { AlarmDescription: description, ...properties, Period: ALARM_DEFAULTS.periodSeconds, TreatMissingData: 'notBreaching', ...actions } },
    });
  };

  for (const f of functions) {
    const dimensions = [{ Name: 'FunctionName', Value: { Ref: f.logicalId } }];
    const count = (name: 'errors' | 'throttles', metric: string, id: string, what: string) => {
      const s = setting(f, name, 'count');
      if (s && 'off' in s) return;
      const threshold = Math.max(1, s?.value ?? ALARM_DEFAULTS[name]);
      alarm(f, `${f.logicalId}${id}Alarm`, `${what} of the function ${f.logicalId}: ${threshold} or more in 5 minutes.`, {
        Namespace: 'AWS/Lambda', MetricName: metric, Dimensions: dimensions, Statistic: 'Sum', EvaluationPeriods: 1, Threshold: threshold, ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      });
    };
    count('errors', 'Errors', 'Errors', 'Failed runs');
    count('throttles', 'Throttles', 'Throttles', 'Throttled runs');
    const d = setting(f, 'duration', 'durationOrShare');
    if (!(d && 'off' in d)) {
      const timeout = typeof f.settings['timeout'] === 'number' && f.settings['timeout'] > 0 ? f.settings['timeout'] : fallbackTimeout;
      const seconds = d && !d.share ? Math.min(d.value, timeout) : timeout * (d?.value ?? ALARM_DEFAULTS.durationShare);
      const threshold = Math.round(seconds * 1000);
      alarm(f, `${f.logicalId}DurationAlarm`, `Slowest runs (p99) of the function ${f.logicalId} take more than ${threshold} ms; its timeout is ${timeout} s.`, {
        Namespace: 'AWS/Lambda', MetricName: 'Duration', Dimensions: dimensions, ExtendedStatistic: 'p99', EvaluationPeriods: 3, DatapointsToAlarm: 3, Threshold: threshold, ComparisonOperator: 'GreaterThanThreshold',
      });
    }
  }

  // Queues that another queue or an arrow names as its dead-letter queue.
  const named = new Set<string>();
  const byName = (name: unknown): Resource | undefined => (typeof name === 'string' ? model.resources.find((r) => r.kind === QUEUE && (r.label === name || r.logicalId === name)) : undefined);
  for (const r of model.resources) {
    const target = byName(r.settings['dlq']);
    if (target) named.add(target.id);
  }
  for (const c of model.connections) {
    const target = byName(c.options['dlq']);
    if (target) named.add(target.id);
  }
  const queueName = (logicalId: string) => [{ Name: 'QueueName', Value: { 'Fn::GetAtt': [logicalId, 'QueueName'] } }];
  const deadLetter = (owner: Resource, logicalId: string, source: Resource) => {
    const s = setting(source, 'dlq', 'count');
    if (s && 'off' in s) return;
    const threshold = s?.value ?? ALARM_DEFAULTS.dlqMessages;
    alarm(owner, `${logicalId}MessagesAlarm`, `The dead-letter queue ${logicalId} holds more than ${threshold} messages: something could not be processed.`, {
      Namespace: 'AWS/SQS', MetricName: 'ApproximateNumberOfMessagesVisible', Dimensions: queueName(logicalId), Statistic: 'Maximum', EvaluationPeriods: 1, Threshold: threshold, ComparisonOperator: 'GreaterThanThreshold',
    });
  };
  const dashboardQueues: string[] = [];
  for (const q of queues) {
    dashboardQueues.push(q.logicalId);
    if (named.has(q.id)) {
      deadLetter(q, q.logicalId, q);
    } else {
      const s = setting(q, 'age', 'duration');
      if (!(s && 'off' in s)) {
        const threshold = s?.value ?? ALARM_DEFAULTS.ageSeconds;
        alarm(q, `${q.logicalId}AgeAlarm`, `The oldest message in the queue ${q.logicalId} has waited more than ${threshold} s: its consumer is not keeping up.`, {
          Namespace: 'AWS/SQS', MetricName: 'ApproximateAgeOfOldestMessage', Dimensions: queueName(q.logicalId), Statistic: 'Maximum', EvaluationPeriods: 1, Threshold: threshold, ComparisonOperator: 'GreaterThanThreshold',
        });
      }
    }
    // `dlq=true` makes the queue <Id>DLQ in the template (see the queue kind).
    if (q.settings['dlq'] === true && isLogicalId(`${q.logicalId}DLQ`)) {
      deadLetter(q, `${q.logicalId}DLQ`, q);
      dashboardQueues.push(`${q.logicalId}DLQ`);
    }
  }

  if (options.dashboard !== false && functions.length + dashboardQueues.length > 0) {
    out.push({ logicalId: unique('OperationsDashboard'), body: { Type: 'AWS::CloudWatch::Dashboard', Properties: { DashboardBody: { 'Fn::Sub': JSON.stringify(dashboardBody(functions.map((f) => f.logicalId), dashboardQueues)) } } } });
  }
  return out;
}

/**
 * The dashboard as data. It is turned into JSON and passed through `Fn::Sub`, which fills in
 * `${AWS::Region}`, `${Function}` (the function's name) and `${Queue.QueueName}`. Only logical IDs
 * (letters and digits) are put in it, so no other `${...}` can appear.
 */
export function dashboardBody(functionIds: string[], queueIds: string[]): { widgets: Array<Record<string, unknown>> } {
  const widgets: Array<Record<string, unknown>> = [];
  let y = 0;
  const widget = (x: number, width: number, title: string, metrics: unknown[][], stat: string) => {
    widgets.push({ type: 'metric', x, y, width, height: 6, properties: { title, region: '${AWS::Region}', view: 'timeSeries', stacked: false, period: 300, stat, metrics } });
  };
  for (const id of functionIds.filter(isLogicalId)) {
    if (widgets.length + 3 > MAX_WIDGETS) break;
    const fn = ['FunctionName', `\${${id}}`];
    widget(0, 8, `${id}: runs, errors, throttles`, [['AWS/Lambda', 'Invocations', ...fn], ['AWS/Lambda', 'Errors', ...fn], ['AWS/Lambda', 'Throttles', ...fn]], 'Sum');
    widget(8, 8, `${id}: run time (ms)`, [['AWS/Lambda', 'Duration', ...fn, { stat: 'p50' }], ['AWS/Lambda', 'Duration', ...fn, { stat: 'p99' }]], 'p99');
    widget(16, 8, `${id}: running at once`, [['AWS/Lambda', 'ConcurrentExecutions', ...fn]], 'Maximum');
    y += 6;
  }
  for (const id of queueIds.filter(isLogicalId)) {
    if (widgets.length + 2 > MAX_WIDGETS) break;
    const q = ['QueueName', `\${${id}.QueueName}`];
    widget(0, 12, `${id}: messages sent, received, deleted`, [['AWS/SQS', 'NumberOfMessagesSent', ...q], ['AWS/SQS', 'NumberOfMessagesReceived', ...q], ['AWS/SQS', 'NumberOfMessagesDeleted', ...q]], 'Sum');
    widget(12, 12, `${id}: waiting messages, age of the oldest (s)`, [['AWS/SQS', 'ApproximateNumberOfMessagesVisible', ...q], ['AWS/SQS', 'ApproximateAgeOfOldestMessage', ...q, { yAxis: 'right' }]], 'Maximum');
    y += 6;
  }
  return { widgets };
}

/**
 * The alarms and the dashboard as CloudFormation resources: `{ LogicalId: { Type, Properties } }`,
 * the shape the SAM emitter builds. See `alarmResources` for what is made.
 */
export function emitAlarms(model: AppModel, catalog: Catalog, options: AlarmOptions = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const r of alarmResources(model, catalog, options)) out[r.logicalId] = r.body;
  return out;
}
