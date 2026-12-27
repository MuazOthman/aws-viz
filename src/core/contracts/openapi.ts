/** Writes `openapi.yaml` (OpenAPI 3.0.3) for the HTTP routes of a diagram. aws-viz owns the file. */
import { stringify } from 'yaml';
import type { Catalog } from '../kinds/registry.js';
import { ENDPOINT } from '../kinds/aws/helpers.js';
import { parseHttpRoute } from '../labels.js';
import { managedModel } from '../managed.js';
import type { AppModel, Connection, Resource } from '../model.js';
import { compareStrings } from '../util.js';
import { normaliseSchemaPath, schemaOfConnection, schemaOfResource } from './events.js';

export interface OpenApiOptions {
  title?: string;
  version?: string;
}

export interface HttpRoute {
  /** As API Gateway has it: `GET`, or `ANY`. */
  method: string;
  /** As API Gateway has it: `/items/{id}`, `/{proxy+}`. */
  path: string;
  endpoint: Resource;
  /** What the route calls: a function, or a workflow. */
  target: Resource;
  connection: Connection;
}

const ALL_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch'];
const BODY_METHODS = new Set(['post', 'put', 'patch']);
export const OPENAPI_FILE = 'openapi.yaml';
export const OPENAPI_HEADER = '# Rewritten by aws-viz on every run. Do not edit: change the diagram instead.\n';
const HEADER = OPENAPI_HEADER;

/**
 * True when aws-viz may write `openapi.yaml`: there is none, or the one there is its own.
 * A project can have an OpenAPI file of its own under that name, and that one must never be replaced.
 */
export function mayWriteOpenApi(existing: string | undefined): boolean {
  return existing === undefined || existing.trim() === '' || existing.startsWith(OPENAPI_HEADER);
}

/** The HTTP routes of a diagram: every endpoint named as a route that has an arrow to what it calls. */
export function httpRoutes(model: AppModel): HttpRoute[] {
  const byId = new Map(model.resources.map((r) => [r.id, r]));
  const routes: HttpRoute[] = [];
  for (const endpoint of model.resources) {
    if (endpoint.kind !== ENDPOINT || endpoint.settings['apiType'] === 'websocket' || endpoint.settings['external']) continue;
    const route = parseHttpRoute(endpoint.label);
    if (!route) continue;
    // A route has one target. If the diagram gives it several (which is reported elsewhere), the first by name is described.
    const connection = model.connections
      .filter((c) => c.from === endpoint.id && c.intent !== 'document' && byId.has(c.to))
      .sort((a, b) => compareStrings(byId.get(a.to)!.logicalId, byId.get(b.to)!.logicalId) || compareStrings(a.id, b.id))[0];
    if (!connection) continue;
    routes.push({ method: route.method, path: route.path, endpoint, target: byId.get(connection.to)!, connection });
  }
  return routes.sort((a, b) => compareStrings(a.path, b.path) || compareStrings(a.method, b.method) || compareStrings(a.endpoint.logicalId, b.endpoint.logicalId));
}

/** `/items/{id}/{proxy+}` has the parameters `id` and `proxy`; OpenAPI writes the greedy one without its plus. */
function openApiPath(path: string): { path: string; parameters: Array<{ name: string; greedy: boolean }> } {
  const parameters: Array<{ name: string; greedy: boolean }> = [];
  const converted = path.replace(/\{([^{}/]*)\}/g, (_all, inner: string) => {
    const greedy = inner.endsWith('+');
    const name = greedy ? inner.slice(0, -1) : inner;
    if (name !== '' && !parameters.some((p) => p.name === name)) parameters.push({ name, greedy });
    return `{${name}}`;
  });
  return { path: converted, parameters };
}

function ref(path: string | undefined): Record<string, unknown> | undefined {
  const safe = path === undefined ? undefined : normaliseSchemaPath(path);
  if (safe === undefined) return undefined;
  // The file is written at the top of the project, so a schema is found by its project path.
  return { $ref: './' + safe.split('/').map(encodeURIComponent).join('/') };
}

const pascal = (text: string) =>
  text
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');

/**
 * The OpenAPI document as data. One path item per route path; `ANY` becomes every method.
 * Returns undefined when the diagram has no HTTP routes.
 */
export function buildOpenApi(model: AppModel, catalog: Catalog, options: OpenApiOptions = {}): Record<string, unknown> | undefined {
  void catalog;
  const routes = httpRoutes(managedModel(model));
  if (routes.length === 0) return undefined;
  const operations: Array<{ path: string; method: string; route: HttpRoute; parameters: Array<{ name: string; greedy: boolean }>; any: boolean }> = [];
  const seen = new Set<string>();
  // A route with its own method wins over ANY for that method, as it does in API Gateway.
  for (const any of [false, true]) {
    for (const route of routes) {
      if ((route.method === 'ANY') !== any) continue;
      const { path, parameters } = openApiPath(route.path);
      for (const method of any ? ALL_METHODS : [route.method.toLowerCase()]) {
        if (seen.has(`${method} ${path}`)) continue;
        seen.add(`${method} ${path}`);
        operations.push({ path, method, route, parameters, any });
      }
    }
  }
  const uses = new Map<string, number>();
  for (const o of operations) uses.set(o.route.target.logicalId, (uses.get(o.route.target.logicalId) ?? 0) + 1);
  const ids = new Set<string>();
  const paths: Record<string, Record<string, unknown>> = {};
  operations.sort((a, b) => compareStrings(a.path, b.path) || ALL_METHODS.indexOf(a.method) - ALL_METHODS.indexOf(b.method));
  for (const o of operations) {
    const target = o.route.target;
    // An operation is named after the function behind it. A function behind several operations gets the method and path added.
    const wanted = uses.get(target.logicalId) === 1 ? target.logicalId : `${target.logicalId}${pascal(o.method)}${pascal(o.path)}`;
    let operationId = wanted;
    for (let i = 2; ids.has(operationId); i++) operationId = `${wanted}${i}`;
    ids.add(operationId);

    const operation: Record<string, unknown> = { operationId, summary: target.label };
    const description = o.route.endpoint.settings['description'];
    if (typeof description === 'string' && description !== '') operation['description'] = description;
    if (o.parameters.length > 0) {
      operation['parameters'] = o.parameters.map((p) => ({
        name: p.name,
        in: 'path',
        required: true,
        ...(p.greedy ? { description: 'The rest of the path, including any slashes.' } : {}),
        schema: { type: 'string' },
      }));
    }
    const request = ref(schemaOfConnection(o.route.connection) ?? schemaOfResource(o.route.endpoint));
    if (request && (!o.any || BODY_METHODS.has(o.method))) operation['requestBody'] = { required: true, content: { 'application/json': { schema: request } } };
    const response = ref(schemaOfConnection(o.route.connection, 'response') ?? schemaOfResource(o.route.endpoint, 'response'));
    operation['responses'] = {
      '200': { description: 'Success', ...(response ? { content: { 'application/json': { schema: response } } } : {}) },
      default: { description: 'Error' },
    };
    (paths[o.path] ??= {})[o.method] = operation;
  }
  return {
    openapi: '3.0.3',
    info: { title: options.title !== undefined && options.title.trim() !== '' ? options.title : 'API', version: options.version !== undefined && options.version.trim() !== '' ? options.version : '1.0.0' },
    servers: [
      {
        url: 'https://{apiId}.execute-api.{region}.amazonaws.com',
        variables: { apiId: { default: 'api-id', description: 'The ID of the deployed API: see the RootUrl output of the stack.' }, region: { default: 'us-east-1' } },
      },
    ],
    paths,
  };
}

/**
 * The text of `openapi.yaml` for the HTTP routes of the diagram, or '' when it has none.
 * The same model always gives the same text.
 */
export function emitOpenApi(model: AppModel, catalog: Catalog, options: OpenApiOptions = {}): string {
  const document = buildOpenApi(model, catalog, options);
  if (document === undefined) return '';
  return HEADER + stringify(document, { lineWidth: 0, aliasDuplicateObjects: false });
}
