/** Reads the options of `sam deploy`, from its arguments and from samconfig, to add only what is missing. */
import { isPlainObject } from '../core/util.js';
import { readYaml } from '../core/yaml/cfn.js';

/** The value of an option in a list of arguments, written `--name value` or `--name=value`. The last one counts. */
export function optionValue(args: string[], name: string): string | undefined {
  let found: string | undefined;
  args.forEach((a, i) => {
    if (a === name && args[i + 1] !== undefined) found = args[i + 1];
    else if (a.startsWith(`${name}=`)) found = a.slice(name.length + 1);
  });
  return found;
}

export const hasOption = (args: string[], ...names: string[]): boolean => args.some((a) => names.some((n) => a === n || a.startsWith(`${n}=`)));

/** The simple values (text, true, false) of a samconfig.toml, by table. Lists and numbers are kept as they are written. */
function readToml(text: string): Record<string, Record<string, string>> {
  const tables: Record<string, Record<string, string>> = {};
  let table = '';
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[([^[\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      table = header[1].split('.').map((p) => p.trim().replace(/^(["'])(.*)\1$/, '$2')).join('.');
      continue;
    }
    const entry = /^\s*["']?([A-Za-z0-9_-]+)["']?\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^#]*))/.exec(line);
    if (!entry) continue;
    const value = entry[2] !== undefined ? entry[2].replace(/\\(["\\])/g, '$1') : (entry[3] ?? entry[4].trim());
    (tables[table] ??= {})[entry[1]] = value;
  }
  return tables;
}

/** The settings samconfig has for `sam deploy` in one environment. Names are written with underscores there. */
export function samDeploySettings(file: string, text: string, environment = 'default'): Record<string, string> {
  if (/\.ya?ml$/i.test(file)) {
    const root = readYaml(text).value;
    const section = isPlainObject(root) ? root[environment] : undefined;
    const of = (command: string): Record<string, string> => {
      const c = isPlainObject(section) ? section[command] : undefined;
      const parameters = isPlainObject(c) && isPlainObject(c['parameters']) ? c['parameters'] : {};
      return Object.fromEntries(Object.entries(parameters).map(([k, v]) => [k, String(v)]));
    };
    return { ...of('global'), ...of('deploy') };
  }
  const tables = readToml(text);
  return { ...tables[`${environment}.global.parameters`], ...tables[`${environment}.deploy.parameters`] };
}

/** What a first deployment needs and neither the user nor samconfig says: a bucket for the code, and leave to create roles. */
export function defaultDeployOptions(args: string[], settings: Record<string, string>, nestedStacks: boolean): string[] {
  const out: string[] = [];
  if (!hasOption(args, '--s3-bucket', '--resolve-s3') && !('s3_bucket' in settings) && !('resolve_s3' in settings)) out.push('--resolve-s3');
  // Listed last: sam reads every word after it, up to the next option, as a capability.
  if (!hasOption(args, '--capabilities') && !('capabilities' in settings)) out.push('--capabilities', 'CAPABILITY_IAM', ...(nestedStacks ? ['CAPABILITY_AUTO_EXPAND'] : []));
  return out;
}
