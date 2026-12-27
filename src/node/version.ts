import * as fs from 'fs';
import * as path from 'path';

/**
 * The version of this package. Only the command-line entry points use it: `import.meta` does not exist
 * in a CommonJS bundle, so nothing that src/index.ts exports may need this file.
 */
export function packageVersion(): string {
  try {
    return (JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'package.json'), 'utf-8')) as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
