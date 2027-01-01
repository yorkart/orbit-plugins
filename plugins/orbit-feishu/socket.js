import { tick } from './environment.js';

// ES modules are instantiated in a new isolated context for every invocation.
let host, socket;
export function bind(runtime) { host = runtime; }
export default class Socket {
    static OPEN = 1;
    listeners = {};
    writes = [];
    readyState = 0;
    constructor(url) {
        socket = this;
        host.socket({ action: 'open', url }).then(() => {
            this.readyState = Socket.OPEN;
            this.listeners.open();
        });
    }
    on(name, fn) { this.listeners[name] = fn; return this; }
    removeAllListeners() { this.listeners = {}; }
    send(bytes, callback) {
        this.writes.push(Buffer.from(bytes).toString('base64'));
        callback?.();
    }
    terminate() { this.readyState = 3; }
    close() { this.terminate(); }
}
export async function receive() {
    while (true) {
        const timeout = tick();
        if (socket.readyState !== Socket.OPEN) throw Error('Listener disconnected');
        while (socket.writes.length) await host.socket({ action: 'send', bytes: socket.writes.shift() });
        const frame = await host.socket({ action: 'read', timeout });
        if (frame !== null) await socket.listeners.message(Buffer.from(frame, 'base64'));
    }
}
