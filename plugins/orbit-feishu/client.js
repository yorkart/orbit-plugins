import { Client, CTenantAccessToken, EventDispatcher, WSClient } from '@larksuiteoapi/node-sdk';
import { bind, receive } from './socket.js';

const origin = 'https://open.feishu.cn';
const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

function options(host, { config, secret }, fail, fresh) {
    const appId = config.app_id;
    const tokenKey = appId + '/tenantAccessToken';
    const cache = {
        async get(key) {
            if (fresh || key !== CTenantAccessToken) return;
            const item = await host.cache.get(tokenKey);
            if (item?.expires > Date.now()) return item.token;
        },
        async set(key, token, expires) {
            if (key === CTenantAccessToken && Number.isFinite(expires)) await host.cache.set(tokenKey, { token, expires });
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
            if (responseType === 'stream') {
                const { bytes } = await host.http({ ...request, response: 'bytes' });
                return { data: { readable: true, bytes }, headers: {} };
            }
            const result = await host.http({ ...request, response: 'json-status' });
            const response = result.data;
            if (response?.code !== 0 || result.status < 200 || result.status >= 300) {
                // Invalidate a rejected token. Never replay a write here.
                if ([99991661,99991663,99991668].includes(response?.code))
                    await host.cache.delete(tokenKey);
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
            session = new WSClient({ ...options(host, input, fail), autoReconnect: false,
                onReady: resolve, onError: () => reject(Error('Listener unavailable')) });
            session.start({ eventDispatcher }).catch(reject);
        });
        await host.emit({ type: 'ready' });
        await receive();
    } finally {
        session?.close({ force: true });
    }
}
