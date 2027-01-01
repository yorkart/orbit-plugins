export async function load(plugin) {
  const {default: methods} = await import('data:text/javascript;base64,' + Buffer.from(plugin.handlers).toString('base64'));
  return Object.assign({ platform: { id: plugin.id, origin: plugin.origin, webOrigin: plugin.git?.webOrigin ?? plugin.origin } }, methods);
}
