import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const snapshots = JSON.parse(readFileSync(new URL('../dist/providers.json', import.meta.url)));
function program(name, request) {
  const snapshot = snapshots[name];
  assert.equal(snapshot.api, 2);
  assert.equal(snapshot.id, 'builtin.' + name);
  const handlers = runInNewContext('(' + snapshot.handlers + ')', {}, { timeout: 1000 });
  handlers.http = request;
  handlers.nonce = async () => 'abcd';
  handlers.tool = async ({args}) => {
    const path = args[2] + (args.includes('--params') ? '?' + new URLSearchParams(JSON.parse(args[args.indexOf('--params') + 1])) : '');
    return { ok: true, output: JSON.stringify({ ok: true, ...await request({ path }) }) };
  };
  return handlers;
}

test('Feishu history and live events normalize to the same message, isolating invalid rows', async () => {
  const account = { app_id: 'app', id: 'bot' };
  const raw = { chat_id: 'room', message_id: 'one', create_time: '123', content: 'hello' };
  const api = program('feishu', async ({ path }) => {
    assert.equal(new URL(path, 'https://example.org').searchParams.get('page_token'), 'a+b');
    return { data: { items: [
      { ...raw, message_id: 'self', sender: { open_bot_id: 'bot' } },
      { ...raw, message_id: 'self-app', sender: { id: 'app' } },
      { ...raw, sender: { id: 'user', sender_type: 'user' } },
      { ...raw, chat_id: 'outside' }, { deleted: true, message_id: 'removed' },
    ] } };
  });
  const page = await api.history({ chat: 'room', direct: false, account, cursor: 'a+b', start: 0, end: 1000 });
  const event = await api.event({ account, value: { ...raw, chat_type: 'group', sender_id: 'user', sender_type: 'user' } });
  assert.equal(page.items.length, 3);
  assert.deepEqual(page.items[0].event, event);
  assert.match(page.items[1].error, /crossed/);
  assert.equal(page.items[2].deleted, 'removed');
});

test('WeChat accepts scanner context only and returns invalidation before an explicit stale retry', async () => {
  const operations = [];
  const api = program('wechat', async operation => {
    operations.push(structuredClone(operation));
    if (operation.path?.endsWith('getupdates')) return { get_updates_buf: 'next', msgs: [
      { from_user_id: 'user', message_type: 1, context_token: 'ok' },
      { from_user_id: 'stranger', message_type: 1, context_token: 'wrong' },
      { from_user_id: 'user', message_type: 1, context_token: 'group', group_id: 'team' },
    ] };
    return operations.length === 2 ? { errcode: -14 } : {};
  });
  const page = await api.receive({ user: 'user', cursor: '' });
  assert.equal(page.cursor, 'next');
  assert.equal(page.context, 'ok');
  const message = { title: 'title', fields: [], body: 'body', body_label: 'label' };
  const retry = await api.send({ user: 'user', deliveryId: 'receipt', message, context: page.context });
  assert.equal(operations[1].body.msg.context_token, 'ok');
  assert.equal(retry.retryWithoutContext, true);
  assert.equal(operations.length, 2);
  assert.equal(await api.send({ user: 'user', deliveryId: 'receipt', message, context: null }), true);
  assert.match(operations[2].body.msg.item_list[0].text_item.text, /title.*body/su);
  assert.equal(operations[2].body.msg.client_id, operations[1].body.msg.client_id);
  assert.equal(operations[2].body.msg.context_token, undefined);
});

test('managed manifests expose only supported IM operations', async () => {
  const { validateImProvider } = await import('@yorkart/orbit-sdk');
  for (const [id, item] of Object.entries(snapshots)) validateImProvider(item.capabilities, program(id));
  assert.deepEqual(snapshots.wechat.capabilities, ['message.send','auth.qr','session.refresh']);
  assert.deepEqual(snapshots.feishu.capabilities, ['message.send','message.listen','message.reply','message.react',
    'message.history','message.context','message.attachment','chat.list','chat.members']);
  const paths = [];
  const api = program('feishu', async ({path}) => {
    paths.push(path);
    return {data:{ chat_id:'room', thread_id:'topic', secret:'private' }};
  });
  const reply = await api.reply({target:'m',text:'hello',uuid:'test'});
  assert.equal(reply.status,'sent');
  assert.equal(reply.data.thread_id,'topic');
  assert.equal(reply.data.secret,undefined);
  assert.equal((await api.react({target:'m'})).status,'sent');
  assert.deepEqual(paths,['/open-apis/im/v1/messages/m/reply','/open-apis/im/v1/messages/m/reactions']);
});

test('Feishu maps context and attachment references before crossing the provider boundary', async () => {
  const api = program('feishu', async () => ({ data: { items: [{
    message_id:'om_a', chat_id:'oc_team', body:{content:'{"text":"img_file"}'}, sender:{id:'ou_a',sender_type:'user'},
    create_time:'123', private_field:'hidden',
  }] } }));
  const page = await api.context({meta:{chat_id:'oc_team',message_id:'om_a'},part:'message'});
  assert.deepEqual(JSON.parse(JSON.stringify(page.messages)), [
    {id:'om_a',chat_id:'oc_team',text:'img_file',images:['img_file'],from:'ou_a',at:new Date(123).toISOString()},
  ]);
});

test('WeChat restores only the existing scanner and account during QR verification', async () => {
  const api = program('wechat', async () => ({status:'binded_redirect', ilink_bot_id:'bot', ilink_user_id:'u'}));
  const poll = previous => api.poll({qrcode:'test', previous});
  assert.ok((await poll()).problem);
  assert.ok((await poll({account:'bot',user:'other'})).problem);
  assert.ok((await poll({account:'other',user:'u'})).problem);
  assert.equal((await poll({account:'bot',user:'u'})).restored,true);
});
