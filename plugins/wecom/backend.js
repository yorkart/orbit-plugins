({
  async send({ message, secret }) {
    const content = [message.title, ...message.fields.map(field => field.label + ' · ' + field.value + (field.url ? ' ' + field.url : '')), message.body].join('\n');
    const result = await this.http({ path: '/cgi-bin/webhook/send?key=' + encodeURIComponent(secret),
      method: 'POST', body: { msgtype: 'text', text: { content } } });
    return result.errcode === 0;
  }
})
