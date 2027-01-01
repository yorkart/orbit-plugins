import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatch } from '@yorkart/orbit-sdk/ipc';
import { decodeBundle } from '@yorkart/orbit-sdk';
import { readFileSync } from 'node:fs';
import { load } from './load.js';

test('the packaged WeChat client uses native HTTP and a bounded per-call context', async () => {
  const plugin = decodeBundle(readFileSync('dist/orbit-wechat-4.0.0.orbit'));
  const api = await load(plugin);
  let calls = 0;
  api.request = async (url, init) => {
    assert.equal(new URL(url).origin, plugin.origin);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    assert.ok(init.headers.get('X-WECHAT-UIN'));
    calls++;
    return Response.json({qrcode:'opaque',qrcode_img_content:'image'});
  };
  const result = await dispatch(api, 'authenticate', {}, {platform:api.platform, signal:AbortSignal.timeout(1000)});
  assert.equal(result.prompt.qr, 'image');
  assert.equal(calls, 1);
});

test('Git classifies upstream errors without forwarding credentials or response bodies', async () => {
  const api = await load(decodeBundle(readFileSync('dist/github-3.0.0.orbit')));
  api.request = async () => Response.json({ message:'PRIVATE' }, {status:403});
  await assert.rejects(dispatch(api, 'identity', {token:'PRIVATE'}, {
    platform:api.platform, signal:AbortSignal.timeout(1000), forward:async()=>{}, probe:true,
  }), error => {
    assert.equal(error.info.status,403);
    assert.doesNotMatch(JSON.stringify(error.info), /PRIVATE/);
    return true;
  });
});
