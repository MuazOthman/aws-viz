// Makes the CLI entry point executable after a build.
import fs from 'fs';
import path from 'path';
const main = path.join(import.meta.dirname, '..', 'dist', 'cli', 'bin.js');
if (fs.existsSync(main)) fs.chmodSync(main, 0o755);
