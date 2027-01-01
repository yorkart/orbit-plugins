import { Script } from 'node:vm';
import { connect } from '@yorkart/orbit-sdk/bridge';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { decodeBundle, filename, validateImProvider } from '@yorkart/orbit-sdk';

const read = name => readFileSync(new URL('../dist/' + name, import.meta.url));
const catalog = JSON.parse(read('registry.json'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const archives = {};
const plugins = ['github', 'gitlab'].map(id => {
  const item = catalog.plugins.find(entry => entry.id === id);
  if (!item) throw Error('Missing release package ' + id);
  const bytes = read(filename(item));
  const plugin = decodeBundle(bytes);
  if (plugin.id !== id || !plugin.git || digest(bytes) !== item.distribution.sha256) throw Error('Rebuild ' + id);
  archives[id] = item.distribution.sha256;
  return { plugin, sha256: digest(JSON.stringify(plugin)) };
});
writeFileSync('dist/default-git.json', JSON.stringify({ api: 2, plugins, archives }, null, 2) + '\n');

// Privileged, distribution-pinned programs. These are never registry downloads.
const providers = {};
for (const name of readdirSync('providers').sort()) {
  const manifest = JSON.parse(readFileSync('providers/' + name + '/plugin.json'));
  const handlers = readFileSync('providers/' + name + '/backend.js', 'utf8');
  if (manifest.api !== 2 || manifest.id !== 'builtin.' + name || !manifest.origin || !/^[a-z][a-z0-9_-]{0,31}$/u.test(name)) throw Error('Invalid provider');
  const api = new Script('(' + handlers + ')', { filename: name + '/backend.js' }).runInNewContext({}, { timeout: 1000 });
  validateImProvider(manifest.capabilities, api);
  const html = '<script>window.orbit=(' + connect.toString() + ')()</script>' + readFileSync('providers/' + name + '/index.html','utf8');
  providers[name] = { ...manifest, handlers, frontend: { html, size: 'medium' } };
}
writeFileSync('dist/providers.json', JSON.stringify(providers, null, 2) + '\n');
