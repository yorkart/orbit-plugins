export class Failure extends Error {
  constructor(info) { super('Plugin execution failed'); this.info = info; }
}
async function readBody(response, maximum) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    if ((size += chunk.length) > maximum) throw Error();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function json(response, maximum) {
  return JSON.parse((await readBody(response, maximum)).toString('utf8'));
}
export async function request(options) {
  const { path, headers: fields = {}, body, method: verb = 'GET', response: mode, probe } = options;
  const origin = options.origin ?? this.platform.origin;
  const url = new URL(path, origin);
  if (url.origin !== origin || url.protocol !== 'https:' || url.username || url.password) throw Error('Invalid endpoint');
  const headers = new Headers(fields);
  const git = !!this.decodeHttp;
  const signal = this.signal;
  const send = this.request ?? fetch;
  if (git && verb === 'POST') {
    if (this.operation !== 'reply' || this.written) throw Error('Unexpected Git write');
    this.written = true;
  }
  if (body !== undefined) headers.set('content-type','application/json');
  try {
    const response = await send(url.href, { method: verb, headers, redirect: 'error', signal,
      ...(body !== undefined && { body: JSON.stringify(body) }) });
    if (git && verb === 'POST' && (response.ok || response.status >= 500)) await this.report({ kind: 'write' });
    const status = response.status;
    const error = response.ok ? null : await json(response, 65536).catch(() => null);
    const decision = git ? this.decodeHttp({
      method: verb, status, response: mode, verifying: this.probe, message: String(error?.message ?? '').slice(0, 4096),
      headers: Object.fromEntries([...response.headers].filter(([key]) => /^(x-[a-z0-9-]+|retry-after|link)$/.test(key))),
    }) : {};
    if (git && ['verified','unavailable'].includes(decision.checks))
      await this.report({ kind: 'checks', value: decision.checks });
    if (mode === 'json-status' && !git)
      return { status, data: response.ok ? await json(response, 4 * 1024 * 1024) : error };
    if (mode === 'bytes' && (!response.ok || /application\/(?:[a-z0-9.+-]+\+)?json/i.test(response.headers.get('content-type') ?? '')))
      return { status, data: response.ok ? await json(response, 65536).catch(() => null) : error };
    if (!response.ok) {
      if (decision.optional) return null;
      if (decision.missing) return { missing: true };
      const retry = response.headers.get('retry-after');
      const millis = retry ? Math.max(0, /^\d+$/u.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now()) : undefined;
      const permissions = decision.permissions;
      throw new Failure({ kind: 'http', probe, status, forbidden: status === 403 && !!decision.forbidden, gone: !!decision.gone,
        delay: Number.isFinite(millis) ? millis : undefined,
        permissions: typeof permissions === 'string' && /^[a-z_,;= -]{1,512}$/u.test(permissions) ? permissions : undefined });
    }
    if (mode === 'bytes') {
      return { bytes: (await readBody(response, 4 * 1024 * 1024)).toString('base64') };
    }
    const data = await json(response, 4 * 1024 * 1024);
    return Object.hasOwn(decision, 'next') ? { data, next: decision.next } : data;
  } catch (error) {
    if (error instanceof Failure) throw error;
    const cause = error?.cause ?? error;
    throw new Failure({ kind: 'network', probe, invalid: error instanceof SyntaxError, timeout: error?.name === 'TimeoutError',
      redirect: cause?.message === 'unexpected redirect', code: /^[A-Z_]{2,48}$/u.test(cause?.code) ? cause.code : undefined });
  }
}
