import { ImFailure } from '@yorkart/orbit-sdk/im-events';
import { connector } from '../../shared/connector.js';
const methods = (() => {
  const base_info = { channel_version: '2.4.9', bot_agent: 'Orbit/0.1.0' };
  function truncate(value, maximum) {
    const characters = [...value]; return characters.length <= maximum ? value : maximum === 0 ? '' : `${characters.slice(0, maximum - 1).join('')}…`;
  }
  function messageText(message, maximum) {
    const title = truncate(message.title, Math.min(160, maximum));
    let metadata = '';
    const paragraphs = (value) => value.split(/\r?\n/u).filter((line) => line.trim()).join('\n\n');
    for (const field of message.fields) {
      const value = `\n\n${truncate(field.label, 40)}：${paragraphs(truncate(field.value, field.url === null ? 160 : 80))}${field.url === null ? '' : `\n\n${field.url}`}`;
      if ([...title + metadata + value].length + 300 <= maximum) metadata += value;
    }
    const prefix = `${title}${metadata}\n\n${truncate(message.body_label, 40)}：\n\n`;
    return truncate(prefix + truncate(message.body, Math.max(0, maximum - [...prefix].length)), maximum);
  }
  const stale = data => [data.ret, data.errcode].includes(-14) ||
    ([data.ret, data.errcode].includes(-2) && ['unknown error', 'prepare failed'].includes(data.errmsg?.toLowerCase()));
  function failure(data) {
    for (const field of ['ret', 'errcode']) {
      if (data[field] !== undefined && !Number.isSafeInteger(data[field]))
        throw new ImFailure('invalid', 'Invalid WeChat status code for ' + field);
    }
    if (data.ret || data.errcode) {
      if (stale(data)) throw new ImFailure('credentials', "WeChat session is not ready or has expired. Send a message to the bot first; if it still fails, scan again to link.");
      throw new ImFailure('api', 'WeChat API error (ret=' + (data.ret ?? 0) + ', errcode=' + (data.errcode ?? 0) + ')', { retryable: true });
    }
  }
  const origin = 'https://ilinkai.weixin.qq.com';
  function endpoint(url) {
    if (typeof url !== 'string' || !/^https:\/\/(?:[a-z0-9-]+\.)+weixin\.qq\.com(?::443)?\/?$/iu.test(url))
      throw Error('Invalid messaging endpoint');
    return url.toLowerCase().replace(/\/$/u,'').replace(/:443$/u,'');
  }
  function read(secret) {
    const parsed = JSON.parse(secret);
    for (const value of [parsed.account_id, parsed.user_id, parsed.bot_token]) {
      if (typeof value !== 'string' || !value || value.length > 4096 || /\p{Cc}/u.test(value)) throw Error();
    }
    parsed.base_url = endpoint(parsed.base_url);
    return parsed;
  }
  function account(c) {
    return { id: JSON.stringify([c.account_id,c.user_id]), name: 'WeChat · ' + c.user_id };
  }
  return {
    async authenticate({secret, continuation, answer}) {
      const previous = secret ? read(secret) : null;
      if (!continuation) {
        const {qrcode,qrcode_img_content} = await this.start({ previous: previous?.bot_token });
        if (!qrcode || !qrcode_img_content) throw Error();
        return {state:'pending', continuation:{qrcode,base:origin},
          prompt:{text:'Scan with WeChat and confirm on your phone.',qr:qrcode_img_content}};
      }
      if (answer !== undefined && !/^[0-9]{1,16}$/u.test(answer)) throw Error();
      this.base = endpoint(continuation.base);
      const result = await this.poll({qrcode:continuation.qrcode,code:answer,
        previous:previous && {account:previous.account_id,user:previous.user_id}});
      if (result.status === 'expired' || result.status === 'verify_code_blocked') throw new ImFailure('credentials', result.message);
      if (result.status !== 'confirmed') {
        const input = result.status === 'need_verifycode';
        return {state:'pending', continuation:{...continuation,base:endpoint(result.redirect ?? this.base)},
          prompt:{text:result.message,input}};
      }
      if (result.restored) return {state:'verified', account:account(previous),credential:secret};
      const credential = JSON.stringify({...result.credentials,base_url:endpoint(result.credentials.base_url ?? this.base)});
      const next = read(credential);
      await this.storage.delete('cursor');
      await this.secrets.delete('context');
      return {state:'verified',account:account(next),credential};
    },
    identity({secret}) { return account(read(secret)); },
    async session({secret}) {
      read(secret);
      return {ready:!!await this.secrets.get('context')};
    },
    async refresh({secret}) {
      const c = read(secret);
      this.base = c.base_url;
      const page = await this.receive({user:c.user_id,token:c.bot_token,cursor:await this.storage.get('cursor') ?? ''});
      if (page.context) await this.secrets.set('context',page.context);
      if (typeof page.cursor === 'string' && page.cursor) await this.storage.set('cursor',page.cursor);
      return this.session({secret});
    },
    async send({secret,message,deliveryId}) {
      const c = read(secret);
      this.base = c.base_url;
      const context = await this.secrets.get('context');
      const deliver = context => this.deliver({user:c.user_id,token:c.bot_token,message,deliveryId,context});
      const result = await deliver(context);
      if (!result?.retryWithoutContext) return result;
      await this.secrets.compareExchange('context',context,null);
      return deliver(null);
    },
    async ilink({ path, body }, token) {
      const headers = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': '132105' };
      if (token) headers.authorization = 'Bearer ' + token;
      if (body) {
        headers.AuthorizationType = 'ilink_bot_token';
        headers['X-WECHAT-UIN'] = await this.nonce();
      }
      const result = await this.http({ origin:this.base, path, method: body ? 'POST' : 'GET', headers, body });
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw Error();
      return result;
    },
    async start({ previous }) {
      const data = await this.ilink({ path: '/ilink/bot/get_bot_qrcode?bot_type=3', body: { local_token_list: previous ? [previous] : [] } });
      return { qrcode: data.qrcode, qrcode_img_content: data.qrcode_img_content };
    },
    async poll({ qrcode, code, previous }) {
      const path = '/ilink/bot/get_qrcode_status?qrcode=' + encodeURIComponent(qrcode) +
        (code === undefined ? '' : '&verify_code=' + encodeURIComponent(code));
      const data = await this.ilink({ path });
      const status = data.status;
      if (typeof status !== 'string') throw new ImFailure('invalid', "WeChat did not return scan status");
      const messages = {
        wait: "Scan with WeChat on your phone.",
        scaned: "Scanned. Continue confirmation in WeChat on your phone.",
        need_verifycode: code === undefined ? "Enter the number displayed in WeChat on your phone to continue connecting."
          : "Number mismatch. Enter the number displayed in WeChat on your phone again.",
        expired: "QR code expired. Generate a new one.",
        verify_code_blocked: "Too many verification attempts. Generate a new QR code later.",
        scaned_but_redirect: "Scanned. Continuing verification.",
        confirmed: "WeChat bot linked. Notifications go to the account used for this scan.",
        binded_redirect: "Restored the locally saved WeChat binding.",
      };
      if (!Object.hasOwn(messages, status)) throw new ImFailure('invalid', "WeChat returned an unknown scan status. Generate a new QR code.");
      const view = { status, message: messages[status] };
      if (status === 'scaned_but_redirect') {
        if (typeof data.redirect_host !== 'string') throw new ImFailure('invalid', "WeChat did not return a redirect URL");
        return { ...view, redirect: 'https://' + data.redirect_host };
      }
      if (status === 'binded_redirect') {
        if (!previous) throw new ImFailure('invalid', "WeChat reports an existing binding, but no matching local credentials exist. Unlink the old connection in WeChat, then scan again.");
        if ((data.ilink_bot_id !== undefined && data.ilink_bot_id !== previous.account) ||
            (data.ilink_user_id !== undefined && data.ilink_user_id !== previous.user))
          throw new ImFailure('invalid', "The binding reported by WeChat does not match the local account. Unlink the old connection in WeChat, then scan again.");
        return { ...view, status: 'confirmed', restored: true };
      }
      if (status !== 'confirmed') return view;
      if (![data.ilink_bot_id, data.ilink_user_id, data.bot_token].every(value => typeof value === 'string' && value))
        throw new ImFailure('invalid', "WeChat returned incomplete binding information");
      return { ...view, credentials: { account_id: data.ilink_bot_id, user_id: data.ilink_user_id,
        bot_token: data.bot_token, base_url: typeof data.baseurl === 'string' ? data.baseurl : undefined } };
    },
    async receive({ cursor, user, token }) {
      const data = await this.ilink({ path: '/ilink/bot/getupdates', body: { get_updates_buf: cursor, base_info } }, token);
      failure(data);
      let context;
      for (const item of Array.isArray(data.msgs) ? data.msgs : []) {
        if (item?.from_user_id === user && item.message_type === 1 && !item.group_id &&
            typeof item.context_token === 'string' && item.context_token) context = item.context_token;
      }
      return { cursor: data.get_updates_buf, context };
    },
    async deliver({ user, deliveryId, message, context, token }) {
      const text = messageText(message, 4000);
      const msg = { from_user_id: '', to_user_id: user, client_id: deliveryId, message_type: 2, message_state: 2,
        item_list: [{ type: 1, text_item: { text } }], ...(context === null ? {} : { context_token: context }) };
      const data = await this.ilink({ path: '/ilink/bot/sendmessage', body: { msg, base_info } }, token);
      if (context !== null && stale(data)) return { retryWithoutContext: true };
      failure(data);
      return true;
    },
  };
})()

export default connector(methods);
