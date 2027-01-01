import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import protobuf from 'protobufjs';
import { decodeBundle } from '@yorkart/orbit-sdk';

const { compile, run } = await import(new URL('./engine.mjs', import.meta.resolve('@yorkart/orbit-sdk/runner')));
const plugin = decodeBundle(readFileSync('dist/orbit-feishu-4.0.0.orbit'));
const program = compile(plugin.handlers);
const app_id = 'cli_abcdef0011223344';
const config = { app_id };
const account = { id: JSON.stringify([app_id,'ou_bot']) };
const policy = { ...plugin.resources, origin: plugin.origin, storage: true };
const invoke = (name, input, runtime) => run(program, name, { config, secret: 'PRIVATE', ...input },
  { signal: AbortSignal.timeout(3000), policy, ...runtime });

test('packaged SDK verifies bot credentials, refreshes expired tokens, isolates workers and reads binary images', async () => {
  assert.deepEqual(plugin.resources, { socketDomains: ['feishu.cn'] });
  assert.equal(plugin.permissions, undefined);
  let grants = 0;
  const runtime = { cache: new Map(), async request(url, options) {
    assert.equal(options.redirect, 'error');
    const { pathname, origin } = new URL(url);
    assert.equal(origin, plugin.origin);
    if (pathname.includes('/tenant_access_token/')) {
      assert.deepEqual(JSON.parse(options.body), { app_id, app_secret: 'PRIVATE' });
      return Response.json({code:0,expire:7200,tenant_access_token:'token' + ++grants});
    }
    assert.equal(options.headers.get('authorization'), 'Bearer token' + grants);
    if (pathname.endsWith('/resources/img_one')) return new Response(Buffer.from([0,255,65]));
    if (pathname.endsWith('/chats')) return Response.json({code:0,data:{items:[]}});
    assert.equal(pathname, '/open-apis/bot/v3/info/');
    return Response.json({code:0,bot:{open_id:'ou_bot',app_name:'Orbit'}});
  } };
  const result = await invoke('authenticate', {}, runtime);
  assert.deepEqual(result, {state:'verified', account:{ ...account, name:'Orbit' }});
  assert.deepEqual(await invoke('attachment', {account,messageId:'om_one',key:'img_one'}, runtime), {bytes:'AP9B'});
  assert.equal(grants, 1);
  for (const item of runtime.cache.values()) item.expires = 1;
  await invoke('chats', {account}, runtime);
  await invoke('chats', {account}, { ...runtime, cache:new Map() });
  assert.equal(grants, 3);
  await invoke('identity', {}, runtime);
  assert.equal(grants, 4);
  assert.equal((await invoke('authenticate', {config:{}}, runtime)).fault.code, 'configuration');
});

test('permission failures expose scoped guidance without upstream diagnostics', async () => {
  const result = await invoke('members', {account,chat:'oc_team',continuation:{joined:true}}, {
    request: async url => url.includes('/tenant_access_token/')
      ? Response.json({code:0,expire:7200,tenant_access_token:'token'})
      : Response.json({code:99991672,msg:'PRIVATE',error:{permission_violations:[
        {subject:'im:chat.members:read'},{subject:'PRIVATE'}]}}, {status:400}),
  });
  assert.match(result.fault.message, /im:chat.members:read/);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

const Frame = protobuf.parse('syntax="proto2";message H{required string key=1;required string value=2;} message F {required uint64 seqID=1;required uint64 logID=2;required int32 service=3;required int32 method=4;repeated H headers=5;optional bytes payload=8;}').root.lookupType('F');
test('official WebSocket client sends ping, dispatches a real protobuf event and ACKs after emit, then exits for recovery', async () => {
  const events = [];
  let closed = false;
  const endpoint = 'wss://msg-frontier.feishu.cn/ws?device_id=demo&service_id=7';
  const request = async (url, options) => {
    assert.equal(new URL(url).pathname, '/callback/ws/endpoint');
    assert.equal(JSON.parse(options.body).AppID, app_id);
    return Response.json({code:0,data:{URL:endpoint,ClientConfig:{PingInterval:30,ReconnectInterval:1,ReconnectCount:0,ReconnectNonce:0}}});
  };
  function connect(url) {
    assert.equal(url, endpoint);
    const socket = { readyState:1, bufferedAmount:0, close() { closed = true; },
      send(bytes) {
        const frame = Frame.decode(bytes);
        if (frame.method === 1) {
          events.push(JSON.parse(Buffer.from(frame.payload).toString()).code);
          socket.onclose();
          return;
        }
        const payload = Buffer.from(JSON.stringify({schema:'2.0',header:{event_id:'evt1',event_type:'im.message.receive_v1',app_id},
          event:{message:{message_id:'om_msg',chat_id:'oc_chat',content:'{"text":"@_bot hello"}',message_type:'text',chat_type:'group',
            mentions:[{key:'@_bot',id:{open_id:'ou_bot'},name:'Bot'}],create_time:'1710000000000'},
          sender:{sender_id:{open_id:'ou_user'},sender_type:'user'}}}));
        const headers = Object.entries({type:'event',message_id:'evt1',sum:'1',seq:'0',trace_id:'demo'}).map(([key,value])=>({key,value}));
        const packet = Frame.encode({seqID:1,logID:1,service:7,method:1,headers,payload}).finish();
        socket.onmessage({data:Uint8Array.from(packet).buffer});
      },
    };
    queueMicrotask(() => socket.onopen());
    return socket;
  }
  await assert.rejects(invoke('listen', {account}, { policy:{...policy,stream:true,events:true}, request, connect,
    emit:async event => events.push(event.value) }), /Stream/);
  assert.equal(closed, true);
  assert.deepEqual(events[0], {type:'ready'});
  assert.equal(events[1].message.text, '@Bot hello');
  assert.equal(events[1].message.mentioned, true);
  assert.equal(events[2], 200);
});

test('history preserves rich mentions, inline images, topic, parent and pagination', async () => {
  const content = JSON.stringify({title:'Topic',content:[[{tag:'at',user_id:'@_user_1'},{tag:'text',text:' see '},{tag:'img',image_key:'img_key'}]]});
  const message = {chat_id:'oc_team',message_id:'om_id',sender:{sender_type:'user',id:'ou_sender'},
    thread_id:'omt_topic',parent_id:'om_parent',root_id:'om_root',create_time:'1710000000000',
    body:{content},mentions:[{key:'@_user_1',id:'ou_bot',name:'Bot'}]};
  const result = await invoke('history', { account,chat:'oc_team',direct:false,thread:'omt_topic',cursor:'a+b' }, {
    request:async url => {
      if (url.includes('/tenant_access_token/')) return Response.json({code:0,expire:7200,tenant_access_token:'token'});
      assert.equal(new URL(url).searchParams.get('page_token'),'a+b');
      return Response.json({code:0,data:{items:[message],has_more:true,page_token:'next'}});
    },
  });
  assert.equal(result.cursor,'next');
  assert.deepEqual(result.items[0].event,{id:'om_id',chat:'oc_team',sender:'ou_sender',direct:false,mentioned:true,
    thread:'omt_topic',parent:'om_parent',root:'om_root',time:1710000000000,text:'Topic\n@Bot see img_key',images:['img_key'],human:true});
});

test('a rejected token is evicted without automatically repeating a reply', async () => {
  let grants = 0, posts = 0;
  const runtime = {cache:new Map(),request:async url => {
    if (url.includes('/tenant_access_token/')) return Response.json({code:0,expire:7200,tenant_access_token:'token' + ++grants});
    if (url.endsWith('/reply')) { posts++; return Response.json({code:99991663,msg:'expired'}); }
    return Response.json({code:0,data:{items:[]}});
  }};
  assert.equal((await invoke('reply',{target:'om_id',text:'ok',uuid:'test'},runtime)).fault.code,99991663);
  await invoke('chats',{account},runtime);
  assert.equal(grants,2);
  assert.equal(posts,1);
});
