/**
 * The `schema` and `response` settings, and where they are accepted. Until they are part of the kinds and
 * rules themselves, `withContractSettings` gives a catalog that accepts them.
 */
import { Catalog } from '../kinds/registry.js';
import { BUS, ENDPOINT, FUNCTION, QUEUE, TOPIC } from '../kinds/aws/helpers.js';
import type { SettingSpec } from '../settings.js';

export const SCHEMA_SETTING: SettingSpec = {
  type: 'string',
  doc: 'Path of a JSON Schema file for the events this carries, relative to the project. aws-viz generates a type and a check from it for every function that sends or receives them.',
  example: 'events/order-placed.json',
};
export const REQUEST_SCHEMA_SETTING: SettingSpec = {
  type: 'string',
  doc: 'Path of a JSON Schema file for the request body, relative to the project. Used in openapi.yaml and for a generated type.',
  example: 'schemas/create-order.json',
};
export const RESPONSE_SCHEMA_SETTING: SettingSpec = {
  type: 'string',
  doc: 'Path of a JSON Schema file for the response body, relative to the project. Used in openapi.yaml and for a generated type.',
  example: 'schemas/order.json',
};

const CHANNELS = [QUEUE, TOPIC, BUS];

/** The settings each kind gains. */
export function contractSettingsForKind(kind: string): Record<string, SettingSpec> {
  if (CHANNELS.includes(kind)) return { schema: SCHEMA_SETTING };
  if (kind === ENDPOINT) return { schema: REQUEST_SCHEMA_SETTING, response: RESPONSE_SCHEMA_SETTING };
  return {};
}

/** The options each arrow gains: `schema` wherever an event or a request travels, `response` on HTTP routes. */
export function contractOptionsForRule(from: string, to: string): Record<string, SettingSpec> {
  if (from === ENDPOINT) return { schema: REQUEST_SCHEMA_SETTING, response: RESPONSE_SCHEMA_SETTING };
  if ((from === FUNCTION && CHANNELS.includes(to)) || CHANNELS.includes(from)) return { schema: SCHEMA_SETTING };
  return {};
}

/** A copy of the catalog whose kinds and arrows accept `schema` and `response`. The original is not changed. */
export function withContractSettings(catalog: Catalog): Catalog {
  const out = new Catalog();
  for (const name of catalog.plugins) out.plugins.push(name);
  for (const k of catalog.kinds) out.addKind({ ...k, settings: { ...contractSettingsForKind(k.kind), ...k.settings } });
  for (const r of catalog.rules) out.addRule({ ...r, options: { ...contractOptionsForRule(r.from, r.to), ...r.options } });
  for (const l of catalog.languages) out.addLanguage(l);
  for (const t of catalog.targets) out.addTarget(t);
  out.reviewRules.push(...catalog.reviewRules);
  return out;
}
