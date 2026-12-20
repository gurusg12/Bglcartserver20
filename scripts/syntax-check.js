import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

const serverSrc = path.resolve(process.cwd(), 'server', 'src');
let checked = 0;

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.name.endsWith('.js')) {
      execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
      checked += 1;
    }
  }
}

if (fs.existsSync(serverSrc)) {
  walk(serverSrc);
}
console.log(`Syntax check passed for ${checked} server JS files.`);
