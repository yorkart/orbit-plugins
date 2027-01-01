import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { load } from './load.js';
import { defineGitConnector } from '@yorkart/orbit-sdk';

async function privatePlatform(provider) {
  const read = name => readFileSync(new URL('../plugins/' + provider + '/' + name, import.meta.url), 'utf8');
  const { git } = JSON.parse(read('plugin.json'));
  const plugin = defineGitConnector({
    ...git, id: 'corp-git', name: 'Company Git', version: '1.0.0', skill: 'Read authorized internal reviews',
    origin: 'https://api.example.org', webOrigin: 'https://code.example.org', handlers: 'export default {}',
  });
  return Object.assign({platform:{id:plugin.id,origin:plugin.origin,webOrigin:plugin.git.webOrigin}},(await import('../plugins/' + provider + '/backend.js')).default);
}

test('private GitLab package scopes nested MR intake and resource names to its own instance', async () => {
  const api = await privatePlatform('gitlab');
  const repository = 'org/team/service', url = 'https://code.example.org/' + repository + '/-/merge_requests/5';
  const trigger = { source: 'corp-git', text: '!5', meta: { repository, issue: 5 }, threads: [{ id: url }] };
  assert.equal((await api.references(trigger))[0], url);
  assert.equal((await api.references({ ...trigger, source: 'gitlab' })).length, 0);
  assert.equal(await api.context({ trigger, resource: 'root' }), 'corp-git/repos/org/team/service/merge_requests/5');
  const start = () => api.pollIntake({ token: 'fixture', repository, identity: { id: '41' }, bots: [], tracked: [url], since: '2026-01-01' });
  const row = { iid: 5, id: 347, title: 'Review', author: { username: 'alex', id: 765 }, created_at: '2026-01-02' };
  const calls = [];
  api.http = api.publish = async operation => {
    calls.push(operation);
    if (operation.path) return { data: [{ ...row, web_url: url }] };
  };
  await start();
  assert.match(calls[0].path, /projects\/org%2Fteam%2Fservice\/merge_requests/);
  assert.equal(calls[1].publish[0].url, url);
  assert.equal(calls.length, 2);
  api.http = api.publish = async () => ({ data: [{ ...row, web_url: url.replace('code.example.org', 'gitlab.com') }] });
  await assert.rejects(start(), /Invalid MR/);
});

test('private GitHub links and inline replies use the configured web host', async () => {
  const api = await privatePlatform('github');
  const repo = 'org/project', url = 'https://code.example.org/org/project/pull/9';
  const links = await api.references({ source: 'corp-git', meta: { repository: repo }, text: url + ' https://github.com/org/project/pull/9' });
  assert.deepEqual([...links], [url]);
  assert.equal(await api.discussion(repo, 9, url + '#discussion_r52'), '52');
  assert.equal(await api.discussion(repo, 9, 'https://github.com/org/project/pull/9#discussion_r52'), undefined);
});
