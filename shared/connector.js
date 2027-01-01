import { request } from './http.js';
import { files } from './files.js';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const paused = Symbol();
function decodeFile(value) {
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > 1024 * 1024) return { text: null, truncated: true, binary: false };
  try {
    if (bytes.includes(0)) throw Error();
    return { text: new TextDecoder('utf8', { fatal: true }).decode(bytes), truncated: false, binary: false };
  } catch { return { text: null, truncated: false, binary: true }; }
}

// Give each call its own transport state, including nested helper calls.
export function connector(methods) {
  return Object.fromEntries(Object.entries(methods).map(([name, fn]) => [name, typeof fn !== 'function' ? fn :
    async function(...args) {
      const deadline = performance.now() + 25000;
      let count = 0, failure;
      const context = Object.assign(Object.create(this), methods, {
        storage: this.storage ?? files(this.root, 'data'),
        secrets: this.secrets ?? files(this.root, 'secrets'),
        nonce: this.nonce ?? (() => Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64')),
        delay: ms => delay(ms, null, {signal:this.signal}),
        decodeFile,
        http: async options => {
          this.signal?.throwIfAborted();
          count++;
          try { return await (this.http ?? request).call(context, options); }
          catch (error) { failure ??= error; throw error; }
        },
        publish: async batch => {
          count++;
          await this.publish(batch, !!failure);
          if (name === 'pollIntake' && batch.checkpoint && !failure &&
              (count >= 448 || performance.now() >= deadline)) throw paused;
        },
      });
      try {
        const result = await fn.apply(context, args);
        if (failure && methods.decodeHttp) throw failure;
        return result;
      } catch (error) {
        if (error === paused) return { paused:true };
        throw error;
      }
    }]));
}
