/**
 * @fileoverview Runs every Learning Studio test file in one process.
 *
 * `node --test test/` is the usual entry point. Some minimal Node builds ship
 * without the glob support that `--test` needs to discover files, so this
 * runner imports the test files explicitly instead:
 *
 *   node test/run_all.mjs
 */

import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(here).filter((f) => f.endsWith('.test.mjs')).sort();
for (const f of files) {
  await import(pathToFileURL(join(here, f)).href);
}
