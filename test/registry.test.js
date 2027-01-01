import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { decodeBundle, filename } from '@yorkart/orbit-sdk';
import { load } from './load.js';

const read = file => readFileSync(new URL('../dist/' + file, import.meta.url));
const catalog = JSON.parse(read('registry.json'));
const plugins = catalog.plugins.map(item => {
  const bytes = read(filename(item));
  return { plugin: decodeBundle(bytes), bytes, item };
});

test('one Feishu package handles notifications and chat subscriptions', () => {
  const entries = plugins.filter(({ item }) => item.origin === 'https://open.feishu.cn');
  assert.deepEqual(entries.map(({ item }) => item.id), ['orbit-feishu']);
  const { plugin } = entries[0];
  for (const capability of ['auth.connect', 'message.send', 'message.listen', 'chat.list'])
    assert.ok(plugin.capabilities.includes(capability));
  assert.doesNotMatch(plugin.frontend.html, /<input\b[^>]*\bname=["']chat(?:_?id)?["']/i);
});

test('each installed connector is independently distributable with a stable upgrade contract', async () => {
  const { installationContract, upgradeIssue } = await import('@yorkart/orbit-sdk/lifecycle');
  const expected = ['checksums.txt', 'registry.json', 'THIRD_PARTY_NOTICES.txt', ...catalog.plugins.map(filename)];
  assert.deepEqual(readdirSync(new URL('../dist/', import.meta.url)).sort(), expected.sort());
  for (const { plugin, item } of plugins) {
    const contract = installationContract(plugin, item.distribution.sha256);
    assert.equal(upgradeIssue(contract, structuredClone(contract)), undefined);
    assert.equal(upgradeIssue(contract, { ...contract, archiveSha256: 'a'.repeat(64) }), 'version');
    assert.ok(!('handlers' in contract));
  }
});
test('every official package declares its own distinct artwork and localized catalog copy', () => {
  const icons = new Set();
  const folders = new URL('../plugins/', import.meta.url);
  const sources = readdirSync(folders, { withFileTypes: true }).filter(dir => dir.isDirectory() && !dir.name.startsWith('.'));
  assert.equal(plugins.length, sources.length);
  for (const dir of sources) {
    const manifest = JSON.parse(readFileSync(new URL(dir.name + '/plugin.json', folders)));
    const { item, plugin } = plugins.find(row => row.plugin.id === manifest.id);
    assert.ok(manifest.icon.paths.length);
    assert.ok(manifest.description.trim());
    assert.ok(manifest.descriptionI18n['zh-CN'].trim());
    for (const key of ['icon', 'description', 'descriptionI18n', 'version']) {
      assert.deepEqual(item[key], manifest[key]);
      assert.deepEqual(plugin[key], manifest[key]);
    }
    icons.add(JSON.stringify(item.icon));
  }
  assert.equal(icons.size, plugins.length);
});
for (const { plugin, bytes, item } of plugins) {
  test(plugin.id + ' registry digest and entry points', async () => {
    assert.equal(catalog.schemaVersion, 3);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), item.distribution.sha256);
    assert.equal(bytes.length, item.distribution.size);
    assert.equal(plugin.id, item.id);
    assert.equal(item.distribution.url, (process.env.ORBIT_BASE_URL ? process.env.ORBIT_BASE_URL.replace(/\/$/, '') + '/' : '') + filename(item));
    assert.doesNotMatch(JSON.stringify(item), /frontend|handlers|resources|SKILL|<script>/);
    // Only test local source from this checkout. Server uses its own isolated runtime.
    const methods = await load(plugin);
    if (plugin.git) {
      methods.http = methods.publish = async ({ path }) => {
        assert.match(path, /\/user$/);
        return { id: 17, login: 'test', username: 'test' };
      };
      assert.equal((await methods.identity({ token: 'test' })).id, '17');
      const ref = { repository: 'org/project', number: 3, url: methods.platform.webOrigin + '/org/project/' + plugin.git.reviewPath + '/3' };
      const input = { token: 'test', repository: ref.repository, identity: { id: '17', login: 'test' }, ref, trackState: true,
        since: '2026-01-01', until: '2026-02-01', access: {}, bots: [], tracked: [] };
      const run = async (name, args) => {
        const events = [], requests = [];
        methods.http = methods.publish = async operation => {
          const { publish, path, response } = operation;
          if (publish) { events.push(...publish); return; }
          requests.push(operation);
          assert.ok(requests.length < 12);
          return /\/3$/.test(path) ? { web_url: ref.url, state: 'closed', closed_at: '2026-01-05', head: { sha: 'abc' } }
            : response === 'checks' ? { check_runs: [] } : response === 'page' ? { data: [], next: '' } : [];
        };
        const value = await methods[name](args);
        return { events: Array.isArray(value) ? events.concat(value) : events, requests, value };
      };
      const intake = await run('pollIntake', input);
      assert.match(intake.requests[0].path, /issues|merge_requests/);
      assert.equal(intake.events.length, 0);
      const pull = await run('pollPull', input);
      assert.equal(pull.events[0].outcome, 'closed');
      assert.equal(pull.events[0].number, 3);
      const reply = { ...input, address: {}, text: 'done', marker: '<!-- fixture -->' };
      const prepare = await run('prepareReply', reply);
      assert.ok(prepare.requests.every(req => !req.method || req.method === 'GET'));
      const sent = await run('reply', { ...reply, plan: prepare.value });
      assert.equal(sent.requests.length, 1);
      assert.equal(sent.requests[0].method, 'POST');
      assert.equal(sent.requests[0].body.body, 'done\n\n<!-- fixture -->');
      assert.equal(sent.value, true);
    } else {
      assert.match(plugin.frontend.html, /orbit.connect.v3/);
      if (plugin.capabilities.includes('auth.connect')) {
        assert.equal(typeof methods.authenticate, 'function');
        assert.equal(typeof methods.identity, 'function');
        return;
      }
      methods.http = async ({ path, method, body }) => {
        assert.equal(path, '/cgi-bin/webhook/send?key=test');
        assert.equal(method, 'POST');
        assert.deepEqual(body, { msgtype: 'text', text: { content: 'OK\ndone' } });
        return { errcode: 0 };
      };
      assert.equal(await methods.send({ secret: 'test', message: { title: 'OK', fields: [], body: 'done' } }), true);
    }
  });
}

async function gitlab() {
  const { plugin } = plugins.find(row => row.plugin.id === 'gitlab');
  return await load(plugin);
}

test('GitLab follows paginated discussions and carries the last acknowledged page', async () => {
  const api = await gitlab(), requests = [], batches = [];
  const ref = { repository: 'group/nested/repo', number: 3, url: 'https://gitlab.com/group/nested/repo/-/merge_requests/3' };
  const note = { author: { id: 2, username: 'alice' }, id: 8, created_at: '2026-01-05', body: 'ok' };
  api.http = api.publish = async operation => {
    if (operation.publish) { batches.push(operation); return; }
    requests.push(operation.path);
    return requests.length === 1 ? { data: [{ id: 'd', notes: [note] }], next: '4' } : { data: [], next: '' };
  };
  await api.pollPull({ ref, continuation: '3', token: 'test', bots: [], identity: { id: '1' } });
  assert.match(requests[0], /page=3$/);
  assert.equal(batches[0].next, '4');
  assert.equal(batches[0].publish[0].address.discussion, 'd');
  assert.match(requests[1], /page=4$/);
  assert.equal(batches[1].next, '');
});

test('GitLab repository checkpoints resume inside an MR and recover when the anchor moves', async () => {
  const api = await gitlab(), repository = 'org/repo';
  const input = { repository, tracked: [], token: 'fixture', identity: { id: '1' }, bots: [], since: '2026-01-01', until: '2026-02-01' };
  const row = iid => ({ id: iid, iid, web_url: 'https://gitlab.com/org/repo/-/merge_requests/' + iid });
  const run = async (continuation, rows, next = '') => {
    const paths = [], checkpoints = [];
    api.http = api.publish = async operation => {
      if (operation.publish) { checkpoints.push(operation.checkpoint); return; }
      paths.push(operation.path);
      assert.ok(paths.length < 10);
      if (operation.path.includes('/discussions')) return { data: [{ id: String(paths.length), notes: [] }], next: paths.length === 2 ? next : '' };
      const url = new URL(operation.path, 'https://gitlab.com');
      assert.equal(url.searchParams.get('updated_before'), input.until);
      assert.equal(url.searchParams.get('updated_after'), input.since);
      return { data: rows.map(row) };
    };
    await api.pollIntake({ ...input, continuation });
    return { paths, checkpoint: checkpoints[0] };
  };
  const first = await run(undefined, [5, 6], '2');
  assert.match(first.paths[1], /5\/discussions.*page=1$/);
  const next = await run(first.checkpoint, [5, 6]);
  assert.match(next.paths[1], /5\/discussions.*page=2$/);
  const complete = await run(next.checkpoint, [5, 6]);
  assert.match(complete.paths[1], /6\/discussions.*page=1$/);
  const shifted = await run(next.checkpoint, [6]);
  assert.match(shifted.paths[1], /merge_requests\?.*page=1$/);
  assert.match(shifted.paths[2], /6\/discussions.*page=1$/);
});

test('GitLab reply deduplication stops on a matching reply across discussion pages', async () => {
  const api = await gitlab(), paths = [];
  api.http = api.publish = async ({ path }) => {
    paths.push(path);
    assert.ok(paths.length <= 2);
    return paths.length === 1 ? { data: [{ id: 'another', notes: [] }], next: '2' } :
      { data: [{ id: 'target', notes: [{ author: { id: 17 }, body: 'delivery-1' }] }], next: '3' };
  };
  const result = await api.prepareReply({ token: 'fixture', ref: { repository: 'group/repo', number: 7 },
    identity: { id: '17' }, marker: 'delivery-1', address: { discussion: 'target' } });
  assert.match(paths[0], /page=1$/);
  assert.match(paths[1], /page=2$/);
  assert.equal(result, 'sent');
});

for (const { plugin } of plugins.filter(item => item.plugin.git)) {
  test(plugin.id + ' workbench uses the verified identity and only reads member files at review revisions', async () => {
    assert.ok(plugin.capabilities.includes('git.read'));
    const api = await load(plugin);
    const input = { repository: 'org/repo', token: 'secret', identity: { id:'19' }, number: 3, path:'file.txt', state:'open' };
    const me = { id:19, login:'user', username:'user' };
    const request = { number:3, iid:3, user:me, author:me, head:{sha:'head'}, base:{sha:'tip'},
      diff_refs:{base_sha:'base',head_sha:'head'}, changed_files:1, changes_count:'1' };
    const file = { id:1, filename:'file.txt', new_path:'file.txt', old_path:'file.txt', diff:'@@ example', patch:'@@ example' };
    const reads = [];
    api.http = async ({path, response, headers}) => {
      assert.equal(headers.authorization ?? headers['private-token'], plugin.id === 'github' ? 'Bearer secret' : 'secret');
      const route = path.split('?')[0];
      if (route.endsWith('/user')) return me;
      if (route.endsWith('/3')) return request;
      if (route.includes('/compare/')) return {merge_base_commit:{sha:'base'}};
      if (route.endsWith('/file.txt')) {
        reads.push(path);
        return { encoding:'base64', content:Buffer.from(path.split('ref=')[1]).toString('base64') };
      }
      if (!path.includes('?')) return { owner:{avatar_url:'https://img.example/avatar'}, namespace:{avatar_url:'/avatar'} };
      const data = /\/(pulls|merge_requests)$/.test(route) ? [request,{...request,user:{},author:{}}]
        : /\/(diffs|files)$/.test(route) ? [file] : [];
      return response === 'page' ? {data,next:''} : response === 'checks' ? {check_runs:[]} : data;
    };
    assert.equal((await api.listPullRequests(input)).pull_requests.length, 1);
    await assert.rejects(api.listPullRequests({...input,identity:{id:'21'}}), /Account/);
    assert.equal((await api.pullRequest(input)).files[0].path, input.path);
    await assert.rejects(api.pullRequestDiff({...input,path:'other'}), /not part/);
    assert.equal(reads.length, 0);
    const diff = await api.pullRequestDiff(input);
    assert.equal(diff.original,'base');
    assert.equal(diff.modified,'head');
    assert.match(diff.patch,/@@ example/);
    assert.equal((await api.pullRequestDiff({...input,patch_only:true})).modified,null);
    assert.match((await api.repositoryInfo(input)).avatar_url,/^https:.*avatar$/);
    assert.match((await api.commitLinks({...input,commit:'abc'})).commit_url,/\/commit\/abc$/);
  });
}

test('GitLab counts requests and published batches and yields at a resumable checkpoint', async () => {
  const api = await gitlab();
  const input = {repository:'org/repo',tracked:[],token:'fixture',identity:{id:'1'},bots:[],since:'2026-01-01'};
  const read = [];
  let cursor;
  api.publish = async batch => { if (batch.checkpoint) cursor = batch.checkpoint; };
  api.http = async ({path}) => {
    if (path.includes('/discussions')) {
      read.push(Number(path.split('/').at(-2)));
      return {data:[]};
    }
    const offset = (Number(new URL(path,api.platform.origin).searchParams.get('page')) - 1) * 100;
    return {data:Array.from({length:Math.min(100,171-offset)},(_,i) => {
      const iid = offset+i+1;
      return {iid,id:iid,author:{id:2,username:'alex'},title:'Review',created_at:input.since,
        web_url:api.platform.webOrigin + '/org/repo/-/merge_requests/' + iid};
    })};
  };
  assert.deepEqual(await api.pollIntake(input), {paused:true});
  assert.ok(cursor && read.length > 0 && read.length < 171);
  await api.pollIntake({...input,continuation:cursor});
  assert.deepEqual(read,Array.from({length:171},(_,i)=>i+1));
});
