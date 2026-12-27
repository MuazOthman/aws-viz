import { emitPython, quote } from '../contracts/schema.js';
import { PYTHON_RUNTIME } from '../emit/versions.js';
import { toSnakeCase } from '../names.js';
import { compareStrings } from '../util.js';
import { commentSafe } from './describe.js';
import { defineLanguage, FunctionDescription, HandlerOutput } from './types.js';

const CONTRACT_HEADER = '# Rewritten by aws-viz on every run. Do not edit: change the schema files instead.\n';
const HEADER = '# Rewritten by aws-viz on every run. Do not edit: your code belongs in handler.py.\n';

function emit({ fn, dir, triggers, targets, sockets, sampleEvent }: FunctionDescription, out: HandlerOutput): void {
  const services = targets.map((t) => t.sdk!).filter((s, i, all) => all.findIndex((x) => x.client === s.client) === i);
  let g = HEADER + 'from __future__ import annotations\n\nimport os\n';
  if (services.length + sockets.length > 0) g += '\nimport boto3\n';
  g += `\n\ndef require_env(name: str) -> str:\n    """Reads an environment variable that the template sets, and fails clearly if it is missing."""\n    value = os.environ.get(name)\n    if not value:\n        raise RuntimeError(f"Environment variable {name} is not set.")\n    return value\n`;
  g += `\n\nclass _Env:\n    """Names and addresses the template passes in. Each is read when first used."""\n`;
  const all = [...targets, ...sockets];
  if (all.length === 0) g += '\n    pass\n';
  for (const t of all) g += `\n    @property\n    def ${toSnakeCase(t.envName)}(self) -> str:\n        return require_env("${t.envName}")\n`;
  g += `\n\nenv = _Env()\n`;
  if (services.length > 0) g += '\n' + services.map((s) => s.pyClient.replace(/'/g, '"')).join('\n') + '\n';
  for (const s of sockets) {
    g += `\n\ndef broadcast_to_${toSnakeCase(s.r.logicalId)}(connection_ids: list[str], data: bytes | str) -> dict[str, list[str]]:\n    """Sends a message to connections of '${s.r.label}', and reports the ones that have gone away."""\n    client = boto3.client("apigatewaymanagementapi", endpoint_url=env.${toSnakeCase(s.envName)})\n    result: dict[str, list[str]] = {"sent": [], "stale": [], "failed": []}\n    for connection_id in connection_ids:\n        try:\n            client.post_to_connection(ConnectionId=connection_id, Data=data)\n            result["sent"].append(connection_id)\n        except client.exceptions.GoneException:\n            result["stale"].append(connection_id)\n        except Exception:  # noqa: BLE001\n            result["failed"].append(connection_id)\n    return result\n`;
  }
  out.generated[`${dir}/aws_viz_generated.py`] = g;

  const ret = triggers.find((t) => t.pyReturn)?.pyReturn;
  let h = `from __future__ import annotations\n\nimport json\nfrom typing import Any\n\n`;
  h += `# This file is yours: aws-viz created it once and will not change it.\n# Clients and environment names for this function are in aws_viz_generated.py,\n# which aws-viz keeps up to date when the diagram changes.\n`;
  h += `import aws_viz_generated as generated  # noqa: F401\n\n\n`;
  h += `def handler(event: dict[str, Any], context: Any) -> ${ret ? 'dict[str, Any]' : 'None'}:\n`;
  if (triggers.length > 0) h += `    """Invoked by ${triggers.map((t) => t.what).join('; ')}."""\n`;
  for (const t of targets) h += `    # ${commentSafe(t.sdk!.pyHint(t.r.label, toSnakeCase(t.envName), t.c)).replace(/\benv\./g, 'generated.env.').replace(/^('[^']*': )/, '$1generated.')}\n`;
  h += `    print(json.dumps(event))\n`;
  h += ret ? `    return ${ret.replace(/'/g, '"')}\n` : `    return None\n`;
  out.scaffolds[`${dir}/handler.py`] = h;
  out.scaffolds[`${dir}/requirements.txt`] = '';
  out.scaffolds[`events/${fn.logicalId}.json`] = JSON.stringify(sampleEvent, null, 2) + '\n';
  out.scaffolds[`${dir}/test_handler.py`] =
    `import importlib.util\nimport json\nimport os\nimport pathlib\nimport sys\n\nHERE = pathlib.Path(__file__).parent\nEVENT = HERE.parents[${dir.split('/').length - 1}] / "events" / "${fn.logicalId}.json"\n\n\n` +
    `def load_handler():\n    """Loads this folder's handler the way Lambda does: with the folder first on the path."""\n    os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")\n    for name in ("handler", "aws_viz_generated"):\n        sys.modules.pop(name, None)\n    sys.path.insert(0, str(HERE))\n    try:\n        spec = importlib.util.spec_from_file_location("handler", HERE / "handler.py")\n        module = importlib.util.module_from_spec(spec)\n        spec.loader.exec_module(module)\n        return module\n    finally:\n        sys.path.remove(str(HERE))\n\n\n` +
    `def test_handles_a_sample_event() -> None:\n    result = load_handler().handler(json.loads(EVENT.read_text()), None)\n    assert result is ${ret ? 'not None' : 'None'}\n`;
  out.optional.push(`events/${fn.logicalId}.json`, `${dir}/requirements.txt`, `${dir}/test_handler.py`);
}

export const python = defineLanguage({
  name: 'python',
  title: 'Python',
  matches: (runtime) => runtime.startsWith('python'),
  defaultRuntime: PYTHON_RUNTIME,
  cdkRuntimeFamily: 'PYTHON',
  artifact(fn, config) {
    const dir = `${config.handlers.directory}/${fn.logicalId}`;
    return { sam: { codeUri: `${dir}/`, handler: 'handler.handler' }, code: { folder: dir, handler: 'handler.handler' } };
  },
  emit,
  finish(_functions, out, { config }) {
    // Every handler folder has a test_handler.py, so pytest must not import them by bare module name.
    out.scaffolds['pytest.ini'] = '[pytest]\naddopts = --import-mode=importlib\ntestpaths = ' + (config.handlers.directory.split('/')[0] || '.') + '\n';
    out.optional.push('pytest.ini');
  },
  // Python functions are packaged one folder each, so each gets the types it uses in its own folder.
  contracts(fn, contracts, taken, { config }) {
    // Names of nested dictionaries must not clash with any contract, in this file or another.
    const names = new Set(taken);
    const parts = [...contracts].sort((a, b) => compareStrings(a.path, b.path)).map((c) => `# From ${quote(c.path)}.\n${emitPython(c.compiled, names)}`);
    return {
      [`${config.handlers.directory}/${fn.logicalId}/aws_viz_contracts.py`]:
        CONTRACT_HEADER + '# Types only: nothing here checks a value when the function runs.\nfrom typing import Any, Dict, List, Literal, NoReturn, NotRequired, TypedDict, Union  # noqa: F401\n\n' + parts.join('\n'),
    };
  },
});
