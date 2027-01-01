import { Client, CTenantAccessToken, EventDispatcher, WSClient } from '@larksuiteoapi/node-sdk';
import { createHash } from 'node:crypto';

// Module lifetime is one worker. Rotate the entire map before a new credential
// is used so a late response from a retired call cannot repopulate it.
let generation, tokens;
function tokenCache(app, secret) {
    const key = createHash('sha256').update(JSON.stringify([app, secret])).digest('hex');
    if (key !== generation) { generation = key; tokens = new Map(); }
    return tokens;
}

const origin = 'https://open.feishu.cn';
const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

export class RetryRead extends Error {}

function options(host, { config, secret }, fail, fresh, retryRead) {
    let issued;
    const appId = config.app_id;
    const tokenKey = appId + '/tenantAccessToken';
    const store = host.cache ?? tokenCache(appId, secret);
    const cache = {
        async get(key) {
            if (fresh || key !== CTenantAccessToken) return;
            const item = await store.get(tokenKey);
            if (item?.expires > Date.now()) {
                issued = item;
                return item.token;
            }
        },
        async set(key, token, expires) {
            if (key === CTenantAccessToken && Number.isFinite(expires)) {
                issued = { token, expires };
                await store.set(tokenKey, issued);
            }
            fresh = false;
        },
    };
    const httpInstance = {
        post(url, data) { return this.request({ url, data, method: 'POST' }); },
        async request({ url, method, headers = {}, data, params = {}, responseType }) {
            if (!url.startsWith(origin + '/')) throw Error('Unexpected SDK endpoint');
            const route = url.slice(origin.length);
            const query = Object.entries(params).filter(([,v]) => v != null)
                .map(([k,v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
            const authorization = headers.Authorization ?? headers.authorization;
            const request = {
                path: route + (query ? '?' + query : ''), method: method.toUpperCase(),
                ...(authorization && { headers: { authorization } }),
                ...(method.toUpperCase() === 'POST' && { body: data }),
            };
            const result = await host.http({ ...request, response: responseType === 'stream' ? 'bytes' : 'json-status' });
            if ('bytes' in result) return { data: { readable: true, bytes: result.bytes }, headers: {} };
            const response = result.data;
            if (responseType === 'stream' || response?.code !== 0 || result.status < 200 || result.status >= 300) {
                if (authorization && (result.status === 401 || [99991661,99991663,99991668].includes(response?.code))) {
                    // A late failure must not evict another invocation's refreshed token.
                    if (issued && store.get(tokenKey) === issued) store.delete(tokenKey);
                    if (retryRead && request.method === 'GET') throw new RetryRead();
                }
                fail(request.method, route, response);
            }
            return response;
        },
    };
    return { appId, appSecret: secret, httpInstance, cache, logger };
}

export function client(...args) { return new Client(options(...args)); }

export async function listen(host, input, fail, onMessage) {
    const { signal } = host;
    signal.throwIfAborted();
    const ready = Promise.withResolvers();
    const ended = Promise.withResolvers();
    const disconnect = () => ended.reject(Error('Listener disconnected'));
    const eventDispatcher = new EventDispatcher({ logger }).register({
        'im.message.receive_v1': async event => {
            if (event.app_id !== input.config.app_id) return;
            try {
                await ready.promise;
                signal.throwIfAborted();
                await onMessage(event);
            } catch (error) {
                disconnect();
                throw error;
            }
        },
    });
    const session = new WSClient({ ...options(host, input, fail), autoReconnect: false,
        wsConfig: { pingTimeout: 10 },
        onReady() { host.emit({ type: 'ready' }).then(ready.resolve, ready.reject); },
        onError: disconnect });
    const abort = () => ended.reject(signal.reason);
    signal.addEventListener('abort', abort, {once:true});
    let timer;
    try {
        session.start({ eventDispatcher }).catch(disconnect);
        await Promise.race([ready.promise, ended.promise]);
        timer = setInterval(() => {
            if (session.getConnectionStatus().state !== 'connected') disconnect();
        }, 250);
        await ended.promise;
    } finally {
        clearInterval(timer);
        signal.removeEventListener('abort', abort);
        session.close({ force: true });
    }
}
