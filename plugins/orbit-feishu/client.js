import { imAttachmentChunkBytes as blockSize, ImFailure } from '@yorkart/orbit-sdk/im-events';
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

// Message images and some file endpoints return the whole body even when a
// range was requested. Keep just one block and stop early when the total is known.
async function resourceBlock(response, offset, json) {
    const { status, headers } = response;
    const range = headers.get('content-range');
    const partial = status === 206;
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(range);
    const start = partial ? 0 : offset;
    const declared = headers.get('content-length');
    const known = !headers.has('content-encoding') && /^\d+$/u.test(declared) ? Number(declared) : undefined;
    const maxBody = partial ? blockSize : 100 * 1024 * 1024;
    const invalid = () => new ImFailure('invalid', 'Invalid Feishu resource range');
    const invalidRange = partial ? !match || Number(match[1]) !== offset : status !== 200 || range;
    if (invalidRange || known !== undefined && known > maxBody) {
        await response.body?.cancel();
        throw invalid();
    }
    let length = 0;
    const chunks = [], error = [];
    for await (const part of response.body ?? []) {
        if (json && offset && length + part.length <= 65536) error.push(part);
        const from = Math.max(0, start - length);
        const end = Math.min(part.length, start + blockSize - length);
        if (end > from) chunks.push(Buffer.from(part.subarray(from,end)));
        length += part.length;
        if (length > maxBody || known !== undefined && length > known) throw invalid();
        if (!partial && known !== undefined && length >= start + blockSize && known > length) break;
    }
    if (partial && Number(match[2]) !== offset + length - 1 || known !== undefined && length < start + blockSize && known !== length) throw invalid();
    const total = partial ? Number(match[3]) : known ?? length;
    const data = Buffer.concat(chunks);
    if (json && total <= 65536) {
        try {
            const detail = JSON.parse((offset ? Buffer.concat(error) : data).toString('utf8'));
            if (Number.isInteger(detail?.code) && detail.code && (detail.msg || detail.code >= 99990000)) return { error:detail };
        } catch { /* Preserve non-JSON files with a JSON content type. */ }
    }
    return { chunk:{ offset, total, bytes:data.toString('base64') } };
}

function options(host, { config, secret, offset = 0 }, fail, fresh, retryRead) {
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
                headers: { ...(authorization && { authorization }), ...(headers.Range && { range:headers.Range }) },
                ...(method.toUpperCase() === 'POST' && { body: data }),
            };
            const result = await host.http({ ...request, response: responseType === 'stream' ? 'stream' : 'json-status' });
            let response = result.data;
            if (result.response) {
                const { headers } = result.response;
                // A token error can arrive with HTTP 200, even on a binary request.
                const json = result.status === 200 && !headers.has('content-disposition') &&
                    /application\/(?:[a-z0-9.+-]+\+)?json/i.test(headers.get('content-type') ?? '');
                const { chunk, error } = await resourceBlock(result.response, offset, json);
                if (chunk) return { data: { readable:true, chunk }, headers:{} };
                response = error;
            }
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
