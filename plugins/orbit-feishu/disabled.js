// The SDK initializes default axios interceptors at import time. Only the
// injected transport can actually perform I/O. Unused Node APIs fail closed.
export default { resolve: () => "", create: () => ({ interceptors: { request: { use() {} }, response: { use() {} } } }) };
export class AxiosError extends Error {}
export const promises = {};
export function isIP() { throw Error('Unavailable'); }
export function gzipSync() { throw Error('Unavailable'); }
