import { load } from './load.js';
import { isImEvent } from '@yorkart/orbit-sdk/im-events';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import protobuf from 'protobufjs';
import { decodeBundle } from '@yorkart/orbit-sdk';

import { WebSocketServer } from 'ws';
import { once } from 'node:events';
const plugin = decodeBundle(readFileSync('dist/orbit-feishu-4.0.0.orbit'));
const program = await load(plugin);
const app_id = 'cli_abcdef0011223344';
const config = { app_id };
const account = { id: JSON.stringify([app_id,'ou_bot']) };
const failure = task => task.then(() => assert.fail('Expected IM failure'), error => {
  assert.equal(error.info?.kind, 'im');
  return error.info;
});
const invoke = (name, input, runtime) => program[name].call(Object.assign(Object.create(program), {
  signal: AbortSignal.timeout(4000), cache: new Map(), ...runtime, emit: value => runtime.emit({kind:'event',value}),
}), { config, secret:'PRIVATE', ...input });

test('packaged SDK verifies bot credentials, refreshes expired tokens, isolates workers and reads binary images', async () => {
  assert.equal(plugin.resources, undefined);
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
  assert.equal((await failure(invoke('authenticate', {config:{}}, runtime))).category, 'configuration');
});

test('one authenticated Feishu app lists subscription chats and sends owner notifications without a chat ID', async () => {
  const sent = [];
  const runtime = { cache: new Map(), async request(url, options) {
    const { pathname, searchParams } = new URL(url);
    if (pathname.includes('/tenant_access_token/'))
      return Response.json({ code:0, expire:7200, tenant_access_token:'token' });
    assert.equal(options.headers.get('authorization'), 'Bearer token');
    if (pathname.endsWith('/bot/v3/info/')) return Response.json({ code:0, bot:{ open_id:'ou_bot', app_name:'Orbit' } });
    if (pathname.endsWith('/chats')) return Response.json({ code:0, data:{ items:[{ chat_id:'oc_team', name:'Team' }] } });
    if (pathname.endsWith('/applications/me')) return Response.json({ code:0, data:{ app:{ owner:{ type:2, owner_id:'ou_owner' } } } });
    assert.equal(pathname, '/open-apis/im/v1/messages');
    assert.equal(searchParams.get('receive_id_type'), 'open_id');
    sent.push(JSON.parse(options.body));
    return Response.json({ code:0, data:{ message_id:'om_card' } });
  } };
  const { account } = await invoke('authenticate', {}, runtime);
  assert.equal((await invoke('chats', { account }, runtime)).items[0].id, 'oc_team');
  const message = { title:'Task completed', fields:[], body_label:'Result', body:'Done' };
  assert.equal(await invoke('send', { message, deliveryId:'delivery' }, runtime), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].receive_id, 'ou_owner');
  assert.equal(sent[0].msg_type, 'interactive');
  assert.equal(sent[0].uuid, 'delivery');
});

test('permission failures expose scoped guidance without upstream diagnostics', async () => {
  const result = await failure(invoke('members', {account,chat:'oc_team',continuation:{joined:true}}, {
    request: async url => url.includes('/tenant_access_token/')
      ? Response.json({code:0,expire:7200,tenant_access_token:'token'})
      : Response.json({code:99991672,msg:'PRIVATE',error:{permission_violations:[
        {subject:'im:chat.members:read'},{subject:'PRIVATE'}]}}, {status:400}),
  }));
  assert.equal(result.category, 'authorization');
  assert.match(result.message, /im:chat.members:read/);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

const Frame = protobuf.parse('syntax="proto2";message H{required string key=1;required string value=2;} message F {required uint64 seqID=1;required uint64 logID=2;required int32 service=3;required int32 method=4;repeated H headers=5;optional bytes payload=8;}').root.lookupType('F');
test('official WebSocket client sends ping, dispatches a real protobuf event and ACKs after emit, then exits for recovery', async t => {
  const events = [];
  const pasted = 'img_' + 'a'.repeat(510);
  const server = new WebSocketServer({host:'127.0.0.1', port:0});
  t.after(() => server.close());
  await once(server, 'listening');
  const endpoint = 'ws://127.0.0.1:' + server.address().port + '/ws?device_id=demo&service_id=7';
  const request = async (url, options) => {
    assert.equal(new URL(url).pathname, '/callback/ws/endpoint');
    assert.equal(JSON.parse(options.body).AppID, app_id);
    return Response.json({code:0,data:{URL:endpoint,ClientConfig:{PingInterval:30,ReconnectInterval:1,ReconnectCount:0,ReconnectNonce:0}}});
  };
  server.on('connection', socket => {
    socket.on('message', bytes => {
        const frame = Frame.decode(bytes);
        if (frame.method === 1) {
          events.push(JSON.parse(Buffer.from(frame.payload).toString()).code);
          socket.close();
          return;
        }
        const payload = Buffer.from(JSON.stringify({schema:'2.0',header:{event_id:'evt1',event_type:'im.message.receive_v1',app_id},
          event:{message:{message_id:'om_msg',chat_id:'oc_chat',content:JSON.stringify({text:'@_bot hello ' + pasted}),message_type:'text',chat_type:'group',
            mentions:[{key:'@_bot',id:{open_id:'ou_bot'},name:'Bot'}],create_time:'1710000000000'},
          sender:{sender_id:{open_id:'ou_user'},sender_type:'user'}}}));
        const headers = Object.entries({type:'event',message_id:'evt1',sum:'1',seq:'0',trace_id:'demo'}).map(([key,value])=>({key,value}));
        const packet = Frame.encode({seqID:1,logID:1,service:7,method:1,headers,payload}).finish();
        socket.send(packet);
    });
  });
  await assert.rejects(invoke('listen', {account}, { request,
    emit:async event => events.push(event.value) }), /disconnected/);
  assert.deepEqual(events[0], {type:'ready'});
  assert.ok(isImEvent(events[1]));
  assert.equal(events[1].message.text, '@Bot hello ' + pasted);
  assert.equal(events[1].message.images, undefined);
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
  assert.equal((await failure(invoke('reply',{target:'om_id',text:'ok',uuid:'test'},runtime))).code,99991663);
  await invoke('chats',{account},runtime);
  assert.equal(grants,2);
  assert.equal(posts,1);
});

test('the SDK closes a silent socket after one missed heartbeat without reconnecting', async t => {
  const server = new WebSocketServer({host:'127.0.0.1', port:0});
  t.after(() => server.close());
  await once(server, 'listening');
  let opens = 0, pings = 0;
  server.on('connection', socket => { opens++; socket.on('message',()=>pings++); });
  const URL = 'ws://127.0.0.1:' + server.address().port + '/ws?device_id=demo&service_id=7';
  const request = async () => Response.json({code:0,data:{URL,ClientConfig:{
    PingInterval:30,ReconnectInterval:1,ReconnectCount:0,ReconnectNonce:0,
  }}});
  await assert.rejects(invoke('listen',{account},{request,signal:AbortSignal.timeout(16000),emit:async()=>{}}),/disconnected/);
  assert.deepEqual({opens,pings},{opens:1,pings:1});
});

test('attachment reads evict rejected tokens and repeat once on either HTTP or API expiry', async () => {
  const input = { messageId:'om_one',key:'img_one' };
  for (const status of [401,200]) {
    let grants = 0, reads = 0;
    const runtime = {cache:new Map(), request:async (url,options) => {
      if (url.includes('/tenant_access_token/'))
        return Response.json({code:0,expire:7200,tenant_access_token:'token' + ++grants});
      assert.equal(options.headers.get('authorization'), 'Bearer token' + grants);
      reads++;
      if (reads === 1) return Response.json({code:99991663},{status});
      return new Response(Buffer.from('image'));
    }};
    assert.equal((await invoke('attachment',input,runtime)).bytes, 'aW1hZ2U=');
    assert.equal((await invoke('attachment',input,runtime)).bytes, 'aW1hZ2U=');
    assert.deepEqual({grants,reads},{grants:2,reads:3});
  }
});

test('permanent attachment failures stop after one refresh and keep diagnostics private', async () => {
  for (const code of [99991663,99991672]) {
    let reads = 0;
    const result = await failure(invoke('attachment',{ messageId:'om_one',key:'img_one' },{request:async url => {
      if (url.includes('/tenant_access_token/')) return Response.json({code:0,expire:7200,tenant_access_token:'token'});
      reads++;
      return Response.json({code,msg:'PRIVATE'},{status:403});
    }}));
    assert.equal(result.category, code === 99991663 ? 'credentials' : 'authorization');
    assert.equal(result.code,code);
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);
    assert.equal(reads,code === 99991663 ? 2 : 1);
  }
});

test('native token cache rotates on credential change and cannot revive a previous generation', async () => {
  let grants = 0;
  const runtime = {cache:undefined, request:async (url,options) => {
    if (url.includes('/tenant_access_token/')) {
      const key = JSON.parse(options.body).app_secret;
      return Response.json({code:0,expire:7200,tenant_access_token:key + ++grants});
    }
    assert.equal(options.headers.get('authorization'), 'Bearer ' + current + grants);
    return Response.json({code:0,data:{items:[]}});
  }};
  let current;
  for (current of ['one','one','two','one']) await invoke('chats', {account,secret:current}, runtime);
  assert.equal(grants, 3);
});

test('oversized history items reject the page before a cursor can be committed', async () => {
  const request = async url => url.includes('/tenant_access_token/')
    ? Response.json({ code:0, expire:7200, tenant_access_token:'token' })
    : Response.json({ code:0, data:{ items:[{
      message_id:'om_big', chat_id:'oc_chat', create_time:'1710000000000', msg_type:'text',
      sender:{ id:'ou_user', sender_type:'user' }, body:{ content:JSON.stringify({text:'大'.repeat(360000)}) },
    }] } });
  await assert.rejects(invoke('history', { account, chat:'oc_chat', direct:false }, { request }), RangeError);
});
