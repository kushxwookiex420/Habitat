// AX-M286 — syntax check for every diagnostic-backend module.
import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

const files = walk(ROOT).sort();
let failed = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    failed += 1;
    process.stderr.write('SYNTAX_FAIL ' + relative(ROOT, file) + '\n');
  }
}
process.stdout.write('Diagnostic backend syntax check: ' + (failed === 0 ? 'PASS' : 'FAIL') + ' (' + (files.length - failed) + '/' + files.length + ')\n');
process.exit(failed === 0 ? 0 : 1);
