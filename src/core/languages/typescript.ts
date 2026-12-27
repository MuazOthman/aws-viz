import type { ModelContext } from '../kinds/registry.js';
import { uniq } from '../util.js';
import { generatedDir, relativeImport } from './describe.js';
import { defineLanguage, FunctionDescription, HandlerOutput } from './types.js';

const SDK_VERSION = '^3.700.0';
const HEADER = '// Rewritten by aws-viz on every run. Do not edit: your code belongs in the handler file.\n';

const WEBSOCKET_HELPER = `${HEADER}import { ApiGatewayManagementApiClient, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi';

export interface BroadcastResult {
  sent: string[];
  /** Connections that have gone away. Delete them from wherever you keep connection IDs. */
  stale: string[];
  failed: Array<{ connectionId: string; error: unknown }>;
}

/** Returns a function that sends one message to many WebSocket connections. */
export function createBroadcaster(endpoint: () => string) {
  let client: ApiGatewayManagementApiClient | undefined;
  return async (connectionIds: string[], data: string | Uint8Array): Promise<BroadcastResult> => {
    client ??= new ApiGatewayManagementApiClient({ endpoint: endpoint() });
    const api = client;
    const result: BroadcastResult = { sent: [], stale: [], failed: [] };
    await Promise.all(
      connectionIds.map(async (connectionId) => {
        try {
          await api.send(new PostToConnectionCommand({ ConnectionId: connectionId, Data: data }));
          result.sent.push(connectionId);
        } catch (error) {
          const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
          if (status === 410) result.stale.push(connectionId);
          else result.failed.push({ connectionId, error });
        }
      }),
    );
    return result;
  };
}
`;

const RUNTIME = `${HEADER}
/** Reads an environment variable that the template sets, and fails clearly if it is missing. */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(\`Environment variable \${name} is not set.\`);
  return value;
}

/** Detail of the event EventBridge sends for an S3 object. */
export interface S3ObjectDetail {
  bucket: { name: string };
  object: { key: string; size?: number; etag?: string; 'version-id'?: string };
  reason?: string;
}
`;

function emit({ fn, dir, triggers, targets, sockets, sampleEvent }: FunctionDescription, out: HandlerOutput, ctx: ModelContext): void {
  const { config } = ctx;
  const gen = generatedDir(config);
  const lambdaTypes = uniq(triggers.flatMap((t) => t.imports)).sort();
  const eventTypes = uniq(triggers.map((t) => t.type));
  const resultTypes = uniq(triggers.map((t) => t.result).filter((x): x is string => x !== undefined));
  const services = targets.map((t) => t.sdk!).filter((s, i, all) => all.findIndex((x) => x.client === s.client) === i);
  const needsS3Detail = eventTypes.some((t) => t.includes('S3ObjectDetail'));

  let g = HEADER;
  if (lambdaTypes.length > 0) g += `import type { ${lambdaTypes.join(', ')} } from 'aws-lambda';\n`;
  for (const s of services) g += s.imports.join('\n') + '\n';
  const runtimeImports = [...(targets.length + sockets.length > 0 ? ['requireEnv'] : [])];
  if (runtimeImports.length > 0) g += `import { ${runtimeImports.join(', ')} } from './runtime';\n`;
  if (needsS3Detail) g += `import type { S3ObjectDetail } from './runtime';\n`;
  if (sockets.length > 0) g += `import { createBroadcaster } from './websocket';\n`;
  g += `\n/** What '${fn.label}' is invoked with${triggers.length ? `: ${triggers.map((t) => t.what).join('; ')}` : ''}. */\n`;
  g += `export type Event = ${eventTypes.length > 0 ? eventTypes.join(' | ') : 'unknown'};\n`;
  g += `export type Result = ${resultTypes.length > 0 ? resultTypes.join(' | ') + (resultTypes.length < triggers.length ? ' | void' : '') : 'void'};\n`;
  if (targets.length + sockets.length > 0) {
    g += `\n/** Names and addresses the template passes in. Each is read when first used. */\nexport const env = {\n`;
    for (const t of [...targets, ...sockets]) g += `  /** ${ctx.kindOf(t.r).title} '${t.r.label}'. */\n  get ${t.prop}(): string {\n    return requireEnv('${t.envName}');\n  },\n`;
    g += `};\n`;
  }
  if (services.length > 0) g += '\n' + services.map((s) => s.declaration).join('\n') + '\n';
  for (const s of sockets) {
    g += `\n/** Sends a message to connections of '${s.r.label}', and reports the ones that have gone away. */\nexport const broadcastTo${s.r.logicalId} = createBroadcaster(() => env.${s.prop});\n`;
    out.generated[`${gen}/websocket.ts`] = WEBSOCKET_HELPER;
    out.dependencies['@aws-sdk/client-apigatewaymanagementapi'] = SDK_VERSION;
  }
  out.generated[`${gen}/${fn.logicalId}.ts`] = g;
  for (const s of services) for (const p of s.packages) out.dependencies[p] = SDK_VERSION;

  const importPath = relativeImport(dir, `${gen}/${fn.logicalId}`);
  const hints = [
    ...targets.map((t) => t.sdk!.hint(t.r.label, t.prop, t.c)),
    ...sockets.map((s) => `Send to '${s.r.label}': const { stale } = await broadcastTo${s.r.logicalId}(connectionIds, JSON.stringify({ ... })); then forget the stale connection IDs.`),
  ];
  const ret = triggers.find((t) => t.ret)?.ret;
  let h = `import type { Event, Result } from '${importPath}';\n`;
  h += `\n// This file is yours: aws-viz created it once and will not change it.\n`;
  h += `// Clients, environment names and event types for this function are in ${gen}/${fn.logicalId}.ts,\n// which aws-viz keeps up to date when the diagram changes.\n`;
  h += `\nexport const Handler = async (event: Event): Promise<Result> => {\n`;
  for (const hint of hints) h += `  // ${hint}\n`;
  h += `  console.log(JSON.stringify(event));\n`;
  if (ret) h += `  return ${ret};\n`;
  h += `};\n`;
  out.scaffolds[`${dir}/${fn.logicalId}.ts`] = h;

  out.scaffolds[`events/${fn.logicalId}.json`] = JSON.stringify(sampleEvent, null, 2) + '\n';
  const eventPath = relativeImport(dir, `events/${fn.logicalId}.json`);
  let t = `import { expect, test } from 'vitest';\nimport event from '${eventPath}';\nimport { Handler } from './${fn.logicalId}';\n\n`;
  t += `// A starter test: it calls the handler with the sample event in events/${fn.logicalId}.json.\n`;
  t += `test('${fn.logicalId} handles a sample event', async () => {\n  const result = await Handler(event as never);\n`;
  t += ret ? `  expect(result).toBeDefined();\n` : `  expect(result).toBeUndefined();\n`;
  t += `});\n`;
  out.scaffolds[`${dir}/${fn.logicalId}.test.ts`] = t;
  out.optional.push(`events/${fn.logicalId}.json`, `${dir}/${fn.logicalId}.test.ts`);
}

export const typescript = defineLanguage({
  name: 'typescript',
  title: 'TypeScript',
  matches: (runtime) => runtime.startsWith('nodejs'),
  defaultRuntime: 'nodejs24.x',
  cdkRuntimeFamily: 'NODEJS',
  npm: true,
  artifact(fn, config) {
    const id = fn.logicalId;
    if (config.build === 'webpack') {
      const at = { folder: `build/${id}`, handler: `${id}.Handler` };
      return { sam: { codeUri: at.folder, handler: at.handler }, code: at };
    }
    const base = `${config.handlers.directory}/${id}/${id}`;
    return {
      sam: {
        codeUri: './',
        handler: `${base}.Handler`,
        metadata: { BuildMethod: 'esbuild', BuildProperties: { Minify: false, Target: 'es2022', Sourcemap: true, EntryPoints: [`${base}.ts`] } },
      },
      code: { entry: `${base}.ts`, export: 'Handler' },
    };
  },
  emit,
  finish(_functions, out, ctx) {
    out.generated[`${generatedDir(ctx.config)}/runtime.ts`] = RUNTIME;
    Object.assign(out.devDependencies, { '@types/aws-lambda': '^8.10.150', '@types/node': '^22.0.0', esbuild: '^0.25.0', typescript: '^5.6.0', vitest: '^3.0.0' });
    Object.assign(out.scripts, { typecheck: 'tsc --noEmit', test: 'vitest run' });
  },
});
