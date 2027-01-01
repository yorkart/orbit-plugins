import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { decodeBundle, filename } from '@yorkart/orbit-sdk';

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
