import { isPlainObject } from '../util.js';

/** The result of testing one filter against one event. */
export interface Match {
  matches: boolean;
  /** One sentence that says which part matched or did not. */
  reason: string;
}

const show = (v: unknown): string => {
  const text = typeof v === 'string' ? JSON.stringify(v) : v === undefined ? 'nothing' : JSON.stringify(v);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};
const pairs = (filters: Record<string, string[]>): string =>
  Object.keys(filters).sort().map((k) => `${k}=${filters[k].join('|')}`).join(', ');

/** A value found in an event, with the items of lists that lead to it: `detail.findings` → 2. */
interface Found {
  value: unknown;
  at: Map<string, number>;
}

/** Every value at a path. A list on the way stands for each of its items, as in EventBridge. */
function valuesAt(event: unknown, path: string[]): Found[] {
  let found: Found[] = [{ value: event, at: new Map() }];
  const open = (list: Found[], where: string): Found[] =>
    list.flatMap(({ value, at }) => (Array.isArray(value) ? open(value.map((item, i) => ({ value: item, at: new Map([...at, [`${where}#${at.size}`, i]]) })), where) : [{ value, at }]));
  path.forEach((part, i) => {
    found = open(found, path.slice(0, i).join('.')).flatMap(({ value, at }) => (isPlainObject(value) && value[part] !== undefined && value[part] !== null ? [{ value: value[part], at }] : []));
  });
  return found;
}

/** True when both were found in the same item of every list they share. */
const sameItems = (a: Map<string, number>, b: Map<string, number>): boolean => [...a].every(([list, i]) => (b.get(list) ?? i) === i);

/**
 * Tests an EventBridge event against the pattern aws-viz writes for an arrow's filters.
 * Every key must match (AND); a key matches when the event's value equals one of the listed values
 * (OR). `detail.x.y` reaches into the event's detail. An array in the event matches when any of its
 * items does; keys that reach into an array of objects must all match in the same object. Values are compared as text, the way the pattern is written: the text "5" does not
 * match the number 5.
 */
export function matchEventPattern(filters: Record<string, string[]>, event: Record<string, unknown>): Match {
  const keys = Object.keys(filters).sort();
  if (keys.length === 0) return { matches: false, reason: 'The rule has no filter, so it matches nothing.' };
  const hitsByKey: Found[][] = [];
  for (const key of keys) {
    const path = key.startsWith('detail.') ? key.split('.') : [key];
    const found = valuesAt(event, path);
    const wanted = filters[key];
    if (found.length === 0) return { matches: false, reason: `The event has no '${key}'; the rule wants ${wanted.map(show).join(' or ')}.` };
    const hits = found.filter(({ value }) => (Array.isArray(value) ? value : [value]).some((v) => typeof v === 'string' && wanted.includes(v)));
    if (hits.length > 0) {
      hitsByKey.push(hits);
      continue;
    }
    const value = found.length === 1 ? found[0].value : found.map((x) => x.value);
    const candidates = found.flatMap((x) => (Array.isArray(x.value) ? x.value : [x.value]));
    const sameText = candidates.find((v) => typeof v !== 'string' && !isPlainObject(v) && wanted.includes(String(v)));
    if (sameText !== undefined) {
      return { matches: false, reason: `'${key}' is the ${typeof sameText} ${show(sameText)} in the event, but the rule holds the text ${show(String(sameText))}. EventBridge compares types, so it does not match.` };
    }
    return { matches: false, reason: `'${key}' is ${show(value)} in the event; the rule wants ${wanted.map(show).join(' or ')}.` };
  }
  const together = (i: number, at: Map<string, number>): boolean => i === hitsByKey.length || hitsByKey[i].some((hit) => sameItems(at, hit.at) && together(i + 1, new Map([...at, ...hit.at])));
  if (!together(0, new Map())) return { matches: false, reason: `Every part of ${pairs(filters)} is in the event, but not in one item of the list. EventBridge wants them in the same item.` };
  return { matches: true, reason: `The rule matches: ${pairs(filters)}.` };
}

/** Message attributes in any of the usual shapes: plain values, or `{ Type|DataType, Value|StringValue }`. */
export function messageAttributes(event: Record<string, unknown>): Record<string, unknown> {
  const raw = isPlainObject(event['attributes']) ? event['attributes'] : isPlainObject(event['messageAttributes']) ? event['messageAttributes'] : isPlainObject(event['MessageAttributes']) ? event['MessageAttributes'] : {};
  const out: Record<string, unknown> = {};
  for (const [name, v] of Object.entries(raw)) {
    if (isPlainObject(v)) {
      const type = String(v['Type'] ?? v['DataType'] ?? 'String');
      const value = v['Value'] ?? v['StringValue'] ?? v['stringValue'];
      if (type === 'String.Array' && typeof value === 'string') {
        try {
          out[name] = JSON.parse(value);
          continue;
        } catch {
          // Not a JSON list: keep the text.
        }
      }
      out[name] = type.startsWith('Number') && typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : value;
    } else out[name] = v;
  }
  return out;
}

/**
 * Tests SNS message attributes against a subscription filter policy (scope: message attributes).
 * Every key of the policy must be present and equal one of its values. Text values match only
 * String attributes: a Number attribute needs a numeric filter, which arrow labels don't write.
 */
export function matchSnsFilter(filters: Record<string, string[]>, attributes: Record<string, unknown>): Match {
  const keys = Object.keys(filters).sort();
  if (keys.length === 0) return { matches: true, reason: 'The subscription has no filter, so it receives every message.' };
  for (const key of keys) {
    const wanted = filters[key];
    const value = attributes[key];
    if (value === undefined || value === null) return { matches: false, reason: `The message has no attribute '${key}'; the subscription wants ${wanted.map(show).join(' or ')}.` };
    const candidates = Array.isArray(value) ? value : [value];
    if (candidates.some((v) => typeof v === 'string' && wanted.includes(v))) continue;
    const sameText = candidates.find((v) => typeof v === 'number' && wanted.includes(String(v)));
    if (sameText !== undefined) {
      return { matches: false, reason: `Attribute '${key}' is the number ${show(sameText)}, but the filter holds the text ${show(String(sameText))}. SNS matches text only against String attributes.` };
    }
    return { matches: false, reason: `Attribute '${key}' is ${show(value)}; the subscription wants ${wanted.map(show).join(' or ')}.` };
  }
  return { matches: true, reason: `The filter policy matches: ${pairs(filters)}.` };
}

/** Tests an object key against the prefix and suffix of an S3 trigger. */
export function matchS3Key(key: string, prefix: string | undefined, suffix: string | undefined): Match {
  if (prefix && !key.startsWith(prefix)) return { matches: false, reason: `The key ${show(key)} does not start with ${show(prefix)}.` };
  if (suffix && !key.endsWith(suffix)) return { matches: false, reason: `The key ${show(key)} does not end with ${show(suffix)}.` };
  if (!prefix && !suffix) return { matches: true, reason: 'The trigger has no prefix or suffix, so every key matches.' };
  return { matches: true, reason: `The key ${show(key)} matches${prefix ? ` prefix ${show(prefix)}` : ''}${prefix && suffix ? ' and' : ''}${suffix ? ` suffix ${show(suffix)}` : ''}.` };
}

/** `s3:ObjectCreated:*` matches `s3:ObjectCreated:Put`; the `s3:` prefix is optional in the event. */
export function matchS3Event(wanted: string[], eventName: string): Match {
  const name = eventName.startsWith('s3:') ? eventName : `s3:${eventName}`;
  const hit = wanted.find((w) => (w.endsWith('*') ? name.startsWith(w.slice(0, -1)) : w === name));
  return hit !== undefined
    ? { matches: true, reason: `${name} is covered by ${hit}.` }
    : { matches: false, reason: `The event is ${name}; the trigger listens for ${wanted.join(', ')}.` };
}

/**
 * Tests a request against an HTTP API route. `ANY` takes every method, `{name}` one path segment,
 * `{name+}` the rest of the path, and `$default`-style catch-alls are not used by aws-viz.
 */
export function matchHttpRoute(route: { method: string; path: string }, method: string | undefined, path: string | undefined): Match {
  const name = `${route.method} ${route.path}`;
  if (method !== undefined && route.method !== 'ANY' && route.method !== method.toUpperCase()) {
    return { matches: false, reason: `The request is ${method.toUpperCase()}${path ? ` ${path}` : ''}; the route is ${name}.` };
  }
  if (path !== undefined) {
    const clean = (p: string) => p.split('?')[0].split('/').filter((s) => s !== '');
    const want = clean(route.path);
    const got = clean(path);
    for (let i = 0; i < want.length; i++) {
      const greedy = /^\{[^{}]+\+\}$/.test(want[i]);
      if (greedy && i === want.length - 1) return got.length > i ? { matches: true, reason: `The request matches the route ${name}.` } : { matches: false, reason: `The path ${show(path)} has nothing for ${want[i]} of the route ${name}.` };
      if (i >= got.length) return { matches: false, reason: `The path ${show(path)} is shorter than the route ${name}.` };
      if (/^\{[^{}]+\}$/.test(want[i])) continue;
      if (want[i] !== got[i]) return { matches: false, reason: `The path ${show(path)} does not match the route ${name}.` };
    }
    if (got.length > want.length) return { matches: false, reason: `The path ${show(path)} is longer than the route ${name}.` };
  }
  return { matches: true, reason: method === undefined && path === undefined ? `A request to the route ${name}.` : `The request matches the route ${name}.` };
}
