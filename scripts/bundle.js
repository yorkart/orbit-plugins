import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function bundle(out) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-bundle-'));
  const dependencies = new Set();
  try {
    cpSync('plugins', dir, { recursive: true });
    for (const name of readdirSync(dir)) {
      const { metafile, outputFiles } = await build({
        entryPoints: ['plugins/' + name + '/backend.js'], platform:'node', target:'node24', format:'esm',
        bundle:true, minify:true, write:false, metafile:true, legalComments:'inline',
        banner: { js: 'import { createRequire } from "node:module"; const __dirname = process.cwd(); const require = createRequire(process.cwd() + "/backend.cjs");' },
      });
      writeFileSync(join(dir, name, 'backend.js'), outputFiles[0].contents);
      for (const file of Object.keys(Object.values(metafile.outputs)[0].inputs)) {
        const pkg = file.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1];
        if (pkg) dependencies.add(pkg);
      }
    }
    execFileSync('orbit-plugin', out ? ['build', dir, '--out', out] : ['validate', dir], { stdio: 'inherit' });
    return [...dependencies].sort();
  } finally { rmSync(dir, {recursive:true,force:true}); }
}
if (import.meta.main) console.log((await bundle()).join(' '));
