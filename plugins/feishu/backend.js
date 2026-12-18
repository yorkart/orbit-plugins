({
  *token(config, secret) {
    const result = yield { path: '/open-apis/auth/v3/tenant_access_token/internal', method: 'POST',
      body: { app_id: config.appId, app_secret: secret } };
    if (result.code !== 0 || !result.tenant_access_token) throw Error();
    return result.tenant_access_token;
  },
  *ui_verify({ input }) {
    yield* this.token(input, input.secret);
    return true;
  },
  *send({ message, config, secret, deliveryId }) {
    const token = yield* this.token(config, secret);
    const text = [message.title, ...message.fields.map(field => field.label + ' · ' + field.value + (field.url ? ' ' + field.url : '')), message.body].join('\n');
    const result = yield { path: '/open-apis/im/v1/messages?receive_id_type=chat_id', method: 'POST',
      headers: { authorization: 'Bearer ' + token },
      body: { receive_id: config.chat, msg_type: 'text', content: JSON.stringify({ text }), uuid: deliveryId } };
    return result.code === 0;
  }
})
