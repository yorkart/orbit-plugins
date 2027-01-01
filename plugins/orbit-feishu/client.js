import { Client, CTenantAccessToken, EventDispatcher, WSClient } from '@larksuiteoapi/node-sdk';
import { bind, receive } from './socket.js';

const origin = 'https://open.feishu.cn';
const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

export class RetryRead extends Error {}

function options(host, { config, secret }, fail, fresh, retryRead) {
    let issued;
    const appId = config.app_id;
    const tokenKey = appId + '/tenantAccessToken';
    const cache = {
        async get(key) {
            if (fresh || key !== CTenantAccessToken) return;
            const item = await host.cache.get(tokenKey);
            if (item?.expires > Date.now()) {
                issued = item;
                return item.token;
            }
        },
        async set(key, token, expires) {
            if (key === CTenantAccessToken && Number.isFinite(expires)) {
                issued = { token, expires };
                await host.cache.set(tokenKey, issued);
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
                    if (issued) await host.cache.delete(tokenKey, issued);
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
    bind(host);
    const eventDispatcher = new EventDispatcher({ logger }).register({
        'im.message.receive_v1': async event => {
            if (event.app_id !== input.config.app_id) return;
            await onMessage(event);
        },
    });
    let session;
    try {
        await new Promise((resolve, reject) => {
            session = new WSClient({ ...options(host, input, fail), autoReconnect: false, wsConfig: { pingTimeout: 10 },
                onReady: resolve, onError: () => reject(Error('Listener unavailable')) });
            session.start({ eventDispatcher }).catch(reject);
        });
        await host.emit({ type: 'ready' });
        await receive();
    } finally {
        session?.close({ force: true });
    }
}
