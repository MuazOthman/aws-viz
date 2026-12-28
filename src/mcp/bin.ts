#!/usr/bin/env node
import * as fs from 'fs';
import * as path from 'path';
import { packageVersion } from '../node/version.js';
import { parseArguments } from './main.js';
import { serveStdio } from './server.js';

const options = parseArguments(process.argv.slice(2));
const cwd = path.resolve(process.cwd(), options.cwd);
if (options.problem || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
  // Standard output carries only protocol messages, so problems go to standard error.
  process.stderr.write(`${options.problem ?? `'${cwd}' is not a folder.`}\n`);
  process.exitCode = 1;
} else {
  void serveStdio({ cwd, readOnly: options.readOnly, plugins: options.plugins, version: packageVersion() });
}
