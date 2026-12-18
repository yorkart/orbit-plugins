import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { decodeBundle, filename } from '@yorkart/orbit-sdk';
import vm from 'node:vm';

const read = file => readFileSync(new URL('../dist/' + file, import.meta.url));
const catalog = JSON.parse(read('registry.json'));
const plugins = catalog.plugins.map(item => {
  const bytes = read(filename(item));
  return { plugin: decodeBundle(bytes), bytes, item };
});
for (const { plugin, bytes, item } of plugins) {
  test(plugin.id + ' registry digest and entry points', () => {
    assert.equal(catalog.schemaVersion, 1);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), item.distribution.sha256);
    assert.equal(bytes.length, item.distribution.size);
    assert.equal(plugin.id, item.id);
    assert.equal(item.distribution.url, (process.env.ORBIT_BASE_URL ? process.env.ORBIT_BASE_URL.replace(/\/$/, '') + '/' : '') + filename(item));
    assert.doesNotMatch(JSON.stringify(item), /frontend|handlers|SKILL|<script>/);
    // Only test local source from this checkout. Server uses its own isolated runtime.
    const methods = vm.runInNewContext('(' + plugin.handlers + ')', {}, { timeout: 1000 });
    if (plugin.git) {
      const op = methods.identity({ token: 'test' });
      assert.match(op.next().value.path, /\/user$/);
      assert.equal(op.next({ id: 17, login: 'test', username: 'test' }).value.id, '17');
      const ref = { repository: 'org/project', number: 3, url: methods.platform.webOrigin + '/org/project/' + plugin.git.reviewPath + '/3' };
      const input = { token: 'test', repository: ref.repository, identity: { id: '17', login: 'test' }, ref, trackState: true,
        since: '2026-01-01', until: '2026-02-01', access: {}, bots: [], tracked: [] };
      const run = op => {
        const events = [], requests = [];
        let result = op.next();
        while (!result.done) {
          const { publish, path, response } = result.value;
          if (publish) {
            events.push(...publish);
            result = op.next();
            continue;
          }
          requests.push(result.value);
          assert.ok(requests.length < 12);
          const data = /\/3$/.test(path) ? { web_url: ref.url, state: 'closed', closed_at: '2026-01-05', head: { sha: 'abc' } }
            : response === 'checks' ? { check_runs: [] } : response === 'page' ? { data: [], next: '' } : [];
          result = op.next(data);
        }
        return { events: Array.isArray(result.value) ? events.concat(result.value) : events, requests, value: result.value };
      };
      const intake = run(methods.pollIntake(input));
      assert.match(intake.requests[0].path, /issues|merge_requests/);
      assert.equal(intake.events.length, 0);
      const pull = run(methods.pollPull(input));
      assert.equal(pull.events[0].outcome, 'closed');
      assert.equal(pull.events[0].number, 3);
      const reply = { ...input, address: {}, text: 'done', marker: '<!-- fixture -->' };
      const prepare = run(methods.prepareReply(reply));
      assert.ok(prepare.requests.every(req => !req.method || req.method === 'GET'));
      const sent = run(methods.reply({ ...reply, plan: prepare.value }));
      assert.equal(sent.requests.length, 1);
      assert.equal(sent.requests[0].method, 'POST');
      assert.equal(sent.requests[0].body.body, 'done\n\n<!-- fixture -->');
      assert.equal(sent.value, true);
    } else {
      assert.match(plugin.frontend.html, /orbit.connect.v1/);
      const op = methods.send({ secret: 'test', config: { appId: 'test', chat: 'room' }, message: { title: 'OK', fields: [], body: 'done' } });
      let step = op.next();
      if (step.value.path.includes('token')) step = op.next({ code: 0, tenant_access_token: 'test' });
      assert.equal(step.value.method, 'POST');
      assert.equal(op.next({ code: 0, errcode: 0 }).value, true);
    }
  });
}

test('GitLab handler follows paginated discussions and carries the last acknowledged page', () => {
  const { plugin } = plugins.find(row => row.plugin.id === 'gitlab');
  const methods = vm.runInNewContext('(' + plugin.handlers + ')', {}, { timeout: 1000 });
  const ref = { repository: 'group/nested/repo', number: 3, url: 'https://gitlab.com/group/nested/repo/-/merge_requests/3' };
  const op = methods.pollPull({ ref, continuation: '3', token: 'test', bots: [], identity: { id: '1' } });
  assert.match(op.next().value.path, /page=3$/);
  const note = { author: { id: 2, username: 'alice' }, id: 8, created_at: '2026-01-05', body: 'ok' };
  const page = op.next({ data: [{ id: 'd', notes: [note] }], next: '4' }).value;
  assert.equal(page.next, '4');
  assert.equal(page.publish[0].address.discussion, 'd');
  assert.match(op.next().value.path, /page=4$/);
  assert.equal(op.next({ data: [], next: '' }).value.next, '');
  assert.equal(op.next().done, true);
});

test('GitLab repository checkpoints resume inside an MR and recover when the anchor moves', () => {
  const { plugin } = plugins.find(row => row.plugin.id === 'gitlab');
  const api = vm.runInNewContext('(' + plugin.handlers + ')', {}, { timeout: 1000 });
  const repository = 'org/repo';
  const input = { repository, tracked: [], token: 'fixture', identity: { id: '1' }, bots: [], since: '2026-01-01', until: '2026-02-01' };
  const row = iid => ({ id: iid, iid, web_url: 'https://gitlab.com/org/repo/-/merge_requests/' + iid });
  const start = continuation => {
    const op = api.pollIntake({ ...input, continuation });
    const url = new URL(op.next().value.path, plugin.origin);
    assert.equal(url.searchParams.get('updated_before'), input.until);
    assert.equal(url.searchParams.get('updated_after'), input.since);
    return op;
  };
  const first = start();
  assert.match(first.next({ data: [row(5), row(6)] }).value.path, /5\/discussions.*page=1$/);
  const partial = first.next({ data: [{ id: 'd', notes: [] }], next: '2' }).value.checkpoint;
  const next = start(partial);
  assert.match(next.next({ data: [row(5), row(6)] }).value.path, /5\/discussions.*page=2$/);
  const complete = next.next({ data: [], next: '' }).value.checkpoint;
  assert.match(start(complete).next({ data: [row(5), row(6)] }).value.path, /6\/discussions.*page=1$/);
  const shifted = start(complete);
  assert.match(shifted.next({ data: [row(6)] }).value.path, /merge_requests\?.*page=1$/);
  assert.match(shifted.next({ data: [row(6)] }).value.path, /6\/discussions.*page=1$/);
});

test('GitLab preflight stops on a matching reply across discussion pages', () => {
  const { plugin } = plugins.find(row => row.plugin.id === 'gitlab');
  const methods = vm.runInNewContext('(' + plugin.handlers + ')', {}, { timeout: 1000 });
  const op = methods.prepareReply({ token: 'fixture', ref: { repository: 'group/repo', number: 7 },
    identity: { id: '17' }, marker: 'delivery-1', address: { discussion: 'target' } });
  assert.match(op.next().value.path, /page=1$/);
  assert.match(op.next({ data: [{ id: 'another', notes: [] }], next: '2' }).value.path, /page=2$/);
  const end = op.next({ data: [{ id: 'target', notes: [{ author: { id: 17 }, body: 'delivery-1' }] }], next: '3' });
  assert.equal(end.done, true);
  assert.equal(end.value, 'sent');
});
