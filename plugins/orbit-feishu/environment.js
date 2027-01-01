import { Buffer } from 'buffer';
export { Buffer };
export class TextEncoder { encode(value) { return Buffer.from(value); } }
export class TextDecoder { decode(value) { return Buffer.from(value).toString('utf8'); } }

// Drive SDK heartbeats, liveness and fragment expiry from the single
// interruptible read loop. No native handles survive a listener invocation.
const timers = new Set();
function add(fn, ms, repeat) {
    const timer = { fn, ms, repeat, due: Date.now() + ms, unref() { return this; } };
    timers.add(timer);
    return timer;
}
export const setTimeout = (fn, ms) => add(fn, ms, false);
export const setInterval = (fn, ms) => add(fn, ms, true);
export const clearTimeout = timer => timers.delete(timer);
export const clearInterval = clearTimeout;
export function tick() {
    const now = Date.now();
    for (const timer of [...timers]) {
        if (timer.due > now || !timers.has(timer)) continue;
        if (timer.repeat) timer.due = now + timer.ms;
        else timers.delete(timer);
        timer.fn();
    }
    return Math.max(1, Math.min(60000, ...Array.from(timers, t => t.due - now)));
}
export const __dirname = '/';
