import { connector } from '../../shared/connector.js';
const methods = ({
  async token(config, secret) {
    const result = await this.http({ path: '/open-apis/auth/v3/tenant_access_token/internal', method: 'POST',
      body: { app_id: config.appId, app_secret: secret } });
    if (result.code !== 0 || !result.tenant_access_token) throw Error();
    return result.tenant_access_token;
  },
  async ui_verify({ input }) {
    await this.token(input, input.secret);
    return true;
  },
  async send({ message, config, secret, deliveryId }) {
    const token = await this.token(config, secret);
    const text = [message.title, ...message.fields.map(field => field.label + ' · ' + field.value + (field.url ? ' ' + field.url : '')), message.body].join('\n');
    const result = await this.http({ path: '/open-apis/im/v1/messages?receive_id_type=chat_id', method: 'POST',
      headers: { authorization: 'Bearer ' + token },
      body: { receive_id: config.chat, msg_type: 'text', content: JSON.stringify({ text }), uuid: deliveryId } });
    return result.code === 0;
  }
})

export default connector(methods);
