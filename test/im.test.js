import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

import { decodeBundle, filename } from '@yorkart/orbit-sdk';

const read = file => readFileSync(new URL('../dist/' + file, import.meta.url));
const packages = Object.fromEntries(JSON.parse(read('registry.json')).plugins
  .filter(item => item.id.startsWith('orbit-'))
  .map(item => [item.id.slice(6), decodeBundle(read(filename(item)))]));
function program(name, request) {
  const plugin = packages[name];
  assert.equal(plugin.api, 2);
  assert.equal(plugin.id, 'orbit-' + name);
  const handlers = runInNewContext('(' + plugin.handlers + ')', {}, { timeout: 1000 });
  const files = () => {
    const data = new Map();
    return { get: async k => data.get(k) ?? null, set: async (k,v) => data.set(k,v), delete: async k => data.delete(k),
      compareExchange: async (k,v,next) => data.get(k) === v && !!data.set(k,next) };
  };
  handlers.storage = files();
  handlers.secrets = files();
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
  const { validateImProvider } = await import('@yorkart/orbit-sdk');
  for (const [id, item] of Object.entries(packages)) validateImProvider(item.capabilities, program(id));
  assert.deepEqual(packages.wechat.capabilities, ['message.send','session.refresh','auth.connect']);
  assert.deepEqual(packages.feishu.capabilities, ['message.send','message.listen','message.reply','message.react',
    'message.history','message.context','message.attachment','chat.list','chat.members','auth.connect']);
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

test('authentication keeps scanner state private, supports a challenge and rejects foreign redirects', async () => {
  let data = {qrcode:'opaque',qrcode_img_content:'display'};
  const api = program('wechat',async () => data);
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
  assert.equal(api.identity({secret:verified.credential}).id,verified.account.id);
  assert.ok(!JSON.stringify(verified.account).includes('private'));
});

test('Feishu verifies the remote bot against a bot-only CLI profile and passes the secret on stdin', async () => {
  let bot = 'verified';
  const api = program('feishu', async ({ body, headers }) => {
    if (body) {
      assert.equal(body.app_secret, 'PRIVATE');
      return {code:0,tenant_access_token:'temporary'};
    }
    assert.equal(headers.authorization,'Bearer temporary');
    return {code:0,bot:{open_id:'verified'}};
  });
  api.tool = async ({args,input}) => {
    assert.ok(!args.join(' ').includes('PRIVATE'));
    if (args[1] === 'init') assert.equal(input,'PRIVATE\n');
    const output = args[0] === 'auth' ? JSON.stringify({appId:'app',identities:{bot:{status:'ready'}}})
      : args[0] === 'api' ? JSON.stringify({ok:true,data:{open_id:bot,app_name:'Orbit'}}) : 'strict-mode: bot';
    return {ok:true,output};
  };
  const input = {config:{app_id:'app'},secret:'PRIVATE'};
  const result = await api.authenticate(input);
  assert.equal(result.state,'verified');
  assert.equal(result.account.id,JSON.stringify(['app','verified']));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|temporary/u);
  bot = 'other';
  assert.equal((await api.authenticate(input)).fault.code,'configuration');
  assert.equal((await api.authenticate({config:{},secret:'PRIVATE'})).fault.code,'configuration');
});

test('a late stale send cannot invalidate a newer private context', async () => {
  let count = 0;
  const api = program('wechat', async ({body}) => {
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

test('only the Feishu application ships an exact CLI install recipe for every supported target', () => {
  assert.deepEqual(Object.keys(packages).sort(), ['feishu', 'wechat']);
  assert.equal(packages.wechat.resources.tool, undefined);
  const { binary, env, targets, version } = packages.feishu.resources.tool;
  assert.equal(binary, 'lark-cli');
  assert.equal(env.LARKSUITE_CLI_CONFIG_DIR, '$profile');
  assert.equal(env.LARKSUITE_CLI_DATA_DIR, '$data');
  assert.deepEqual(Object.keys(targets).sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-riscv64', 'linux-x64', 'win32-arm64', 'win32-x64']);
  for (const [target, asset] of Object.entries(targets)) {
    const suffix = target.replace('win32-', 'windows-').replace('-x64', '-amd64');
    assert.equal(asset.url, 'https://github.com/larksuite/cli/releases/download/v' + version +
      '/lark-cli-' + version + '-' + suffix + '.' + asset.format);
    assert.match(asset.binarySha256, /^[0-9a-f]{64}$/);
    assert.match(asset.sha256, /^[0-9a-f]{64}$/);
  }
});
