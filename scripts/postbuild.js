// Makes the CLI entry point executable after a build.
const fs = require('fs');
const path = require('path');
const main = path.join(__dirname, '..', 'dist', 'cli', 'main.js');
if (fs.existsSync(main)) fs.chmodSync(main, 0o755);
