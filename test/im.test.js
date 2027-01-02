import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { load } from './load.js';

import { decodeBundle, filename } from '@yorkart/orbit-sdk';

const read = file => readFileSync(new URL('../dist/' + file, import.meta.url));
const packages = Object.fromEntries(JSON.parse(read('registry.json')).plugins
  .filter(item => item.id.startsWith('orbit-'))
  .map(item => [item.id.slice(6), decodeBundle(read(filename(item)))]));
async function program(name, request) {
  const plugin = packages[name];
  assert.equal(plugin.api, 3);
  assert.equal(plugin.id, 'orbit-' + name);
  const handlers = await load(plugin);
  const files = () => {
    const data = new Map();
    return { get: async k => data.get(k) ?? null, set: async (k,v) => data.set(k,v), delete: async k => data.delete(k),
      compareExchange: async (k,v,next) => data.get(k) === v && !!data.set(k,next) };
  };
  handlers.storage = files();
  handlers.secrets = files();
  handlers.http = request;
  handlers.nonce = async () => 'abcd';
  if (name === 'feishu') {
    handlers.cache = files();
    handlers.http = async r => ({ status: 200, data: r.path.includes('/tenant_access_token/')
      ? { code: 0, expire: 7200, tenant_access_token: 'temporary' } : { code: 0, ...await request(r) } });
    for (const [key, fn] of Object.entries(handlers)) {
      if (typeof fn !== 'function' || ['http','nonce'].includes(key)) continue;
      handlers[key] = input => fn.call(handlers, { config: { app_id: 'app' }, secret: 'test', ...input });
    }
  }
  return handlers;
}

test('Feishu history normalizes messages and isolates invalid rows', async () => {
  const account = { id: JSON.stringify(['app','bot']) };
  const raw = { chat_id: 'room', message_id: 'one', create_time: '123', content: 'hello' };
  const api = await program('feishu', async ({ path }) => {
    assert.equal(new URL(path, 'https://example.org').searchParams.get('page_token'), 'a+b');
    return { data: { items: [
      { ...raw, message_id: 'self', sender: { open_bot_id: 'bot' } },
      { ...raw, message_id: 'self-app', sender: { id: 'app' } },
      { ...raw, sender: { id: 'user', sender_type: 'user' } },
      { ...raw, chat_id: 'outside' }, { deleted: true, message_id: 'removed' },
    ] } };
  });
  const page = await api.history({ chat: 'room', direct: false, account, cursor: 'a+b', start: 0, end: 1000 });
  assert.equal(page.items.length, 3);
  assert.deepEqual(structuredClone(page.items[0].event), { id:'one',chat:'room',sender:'user',text:'hello',time:123,
    human:true,mentioned:false,direct:false,root:'',parent:'',thread:'' });
  assert.match(page.items[1].error, /crossed/);
  assert.equal(page.items[2].deleted, 'removed');
});

test('WeChat accepts scanner context only and returns invalidation before an explicit stale retry', async () => {
  const operations = [];
  const api = await program('wechat', async operation => {
    operations.push(structuredClone(operation));
    if (operation.path?.endsWith('getupdates')) return { get_updates_buf: 'next', msgs: [
      { from_user_id: 'user', message_type: 1, context_token: 'ok' },
      { from_user_id: 'stranger', message_type: 1, context_token: 'wrong' },
      { from_user_id: 'user', message_type: 1, context_token: 'group', group_id: 'team' },
    ] };
    return operations.length === 2 ? { errcode: -14 } : {};
  });
  const secret = JSON.stringify({account_id:'a',user_id:'user',bot_token:'token',base_url:'https://ilinkai.weixin.qq.com'});
  assert.equal((await api.refresh({secret})).ready,true);
  assert.equal(await api.storage.get('cursor'),'next');
  assert.equal(await api.secrets.get('context'),'ok');
  const message = { title: 'title', fields: [], body: 'body', body_label: 'label' };
  assert.equal(await api.send({ secret, deliveryId: 'receipt', message }), true);
  assert.equal(operations[1].body.msg.context_token, 'ok');
  assert.equal(await api.secrets.get('context'),null);
  assert.match(operations[2].body.msg.item_list[0].text_item.text, /title.*body/su);
  assert.equal(operations[2].body.msg.client_id, operations[1].body.msg.client_id);
  assert.equal(operations[2].body.msg.context_token, undefined);
});

test('Official archives expose only supported IM operations', async () => {
  const { validateImProvider, imHandlers } = await import('@yorkart/orbit-sdk');
  for (const [id, item] of Object.entries(packages)) validateImProvider(item.capabilities, await program(id));
  assert.deepEqual(packages.wechat.capabilities, ['message.send','session.refresh','auth.connect']);
  assert.deepEqual(packages.feishu.capabilities, ['message.send','message.listen','message.reply','message.react',
    'message.history','message.context','message.attachment','chat.list','chat.members','auth.connect']);
  assert.deepEqual(Object.keys(await load(packages.feishu)).filter(key=>key !== 'platform').sort(),
    [...new Set(packages.feishu.capabilities.flatMap(cap => imHandlers[cap]))].sort());
  const paths = [];
  const api = await program('feishu', async ({path}) => {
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
  const api = await program('feishu', async () => ({ data: { items: [{
    message_id:'om_a', chat_id:'oc_team', body:{content:'{"image_key":"img_file"}'}, sender:{id:'ou_a',sender_type:'user'},
    create_time:'123', private_field:'hidden',
  }] } }));
  const page = await api.context({meta:{chat_id:'oc_team',message_id:'om_a'},part:'message'});
  assert.deepEqual(JSON.parse(JSON.stringify(page.messages)), [
    {id:'om_a',chat_id:'oc_team',text:'',attachments:[{kind:'image',id:'img_file'}],from:'ou_a',at:new Date(123).toISOString()},
  ]);
});

test('WeChat restores only the existing scanner and account during QR verification', async () => {
  const api = await program('wechat', async () => ({status:'binded_redirect', ilink_bot_id:'bot', ilink_user_id:'u'}));
  const poll = previous => api.poll({qrcode:'test', previous});
  await assert.rejects(poll(), e => e.info.kind === 'im' && e.info.category === 'invalid');
  await assert.rejects(poll({account:'bot',user:'other'}), e => e.info.kind === 'im' && e.info.category === 'invalid');
  await assert.rejects(poll({account:'other',user:'u'}), e => e.info.kind === 'im' && e.info.category === 'invalid');
  assert.equal((await poll({account:'bot',user:'u'})).restored,true);
});

test('authentication keeps scanner state private, supports a challenge and rejects foreign redirects', async () => {
  let data = {qrcode:'opaque',qrcode_img_content:'display'};
  const api = await program('wechat',async () => data);
  const pending = await api.authenticate({});
  assert.equal(pending.prompt.qr,'display');
  assert.ok(!JSON.stringify(pending.prompt).includes('opaque'));
  data = {status:'scaned_but_redirect',redirect_host:'other.example'};
  await assert.rejects(api.authenticate(pending));
  data = {status:'need_verifycode'};
  assert.equal((await api.authenticate(pending)).prompt.input,true);
  data = {status:'confirmed',ilink_bot_id:'a',ilink_user_id:'u',bot_token:'private'};
  const verified = await api.authenticate({...pending,answer:'123'});
  assert.equal(verified.state,'verified');
  assert.equal((await api.identity({secret:verified.credential})).id,verified.account.id);
  assert.ok(!JSON.stringify(verified.account).includes('private'));
});

test('a late stale send cannot invalidate a newer private context', async () => {
  let count = 0;
  const api = await program('wechat', async ({body}) => {
    assert.equal(body.msg.client_id,'fixed');
    if (++count === 1) {
      await api.secrets.set('context','new');
      return {errcode:-14};
    }
    assert.equal(body.msg.context_token,undefined);
    return {};
  });
  const secret = JSON.stringify({account_id:'a',user_id:'u',bot_token:'key',base_url:'https://ilinkai.weixin.qq.com'});
  await api.secrets.set('context','old');
  const message = {title:'Notify',fields:[],body:'done',body_label:'Details'};
  assert.equal(await api.send({secret,deliveryId:'fixed',message}),true);
  assert.equal(count,2);
  assert.equal(await api.secrets.get('context'),'new');
});
