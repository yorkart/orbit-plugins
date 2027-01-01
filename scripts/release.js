import { bundle } from './bundle.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const version = process.env.ORBIT_RELEASE || 'local';
const base = process.env.ORBIT_BASE_URL;
const run = (...args) => execFileSync('orbit-plugin', args, { stdio: 'inherit' });
mkdirSync('dist', { recursive: true });
const staging = mkdtempSync(join('dist', '.build-'));
try {
  await bundle(staging);
  run('registry', staging, '--name', 'Orbit Official Plugins', '--version', version, ...(base ? ['--base-url', base] : []));
  const notices = readFileSync('THIRD_PARTY_NOTICES.txt');
  writeFileSync(join(staging, 'THIRD_PARTY_NOTICES.txt'), notices);
  appendFileSync(join(staging, 'checksums.txt'), createHash('sha256').update(notices).digest('hex') + '  THIRD_PARTY_NOTICES.txt\n');
  const files = readdirSync(staging);
  for (const name of files) renameSync(join(staging, name), join('dist', name));
  // Drop obsolete build outputs when the same checkout is used for a new release.
  for (const name of readdirSync('dist')) {
    if ((name.endsWith('.json') || /^[a-z][a-z0-9_-]*-\d+\.\d+\.\d+\.orbit$/.test(name)) && !files.includes(name)) rmSync(join('dist', name));
  }
} finally {
  rmSync(staging, { recursive: true, force: true });
}
