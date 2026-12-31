(() => {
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
        return { problem: 'im.invalid_wechat_response_status_code_format', params: { p0: field } };
    }
    if (data.ret || data.errcode) return stale(data)
      ? { problem: 'im.wechat_session_is_not_ready_or_has_expired_send' }
      : { problem: 'im.wechat_api_error_ret_errcode', params: { auto0: data.ret ?? 0, auto1: data.errcode ?? 0 } };
  }
  return {
    async request({ path, body }, token) {
      const headers = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': '132105' };
      if (token) headers.authorization = 'Bearer ' + token;
      if (body) {
        headers.AuthorizationType = 'ilink_bot_token';
        headers['X-WECHAT-UIN'] = await this.nonce();
      }
      const result = await this.http({ path, method: body ? 'POST' : 'GET', headers, body });
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw Error();
      return result;
    },
    async start({ previous }) {
      const data = await this.request({ path: '/ilink/bot/get_bot_qrcode?bot_type=3', body: { local_token_list: previous ? [previous] : [] } });
      return { qrcode: data.qrcode, qrcode_img_content: data.qrcode_img_content };
    },
    async poll({ qrcode, code, previous }) {
      const path = '/ilink/bot/get_qrcode_status?qrcode=' + encodeURIComponent(qrcode) +
        (code === undefined ? '' : '&verify_code=' + encodeURIComponent(code));
      const data = await this.request({ path });
      const status = data.status;
      if (typeof status !== 'string') return { problem: 'im.wechat_did_not_return_scan_status' };
      const messages = {
        wait: 'im.scan_with_wechat_on_your_phone',
        scaned: 'im.scanned_continue_confirmation_in_wechat_on_your_phone',
        need_verifycode: code === undefined ? 'im.enter_the_number_displayed_in_wechat_on_your_phone_2'
          : 'im.number_mismatch_enter_the_number_displayed_in_wechat_on',
        expired: 'im.qr_code_expired_generate_a_new_one',
        verify_code_blocked: 'im.too_many_verification_attempts_generate_a_new_qr_code',
        scaned_but_redirect: 'im.scanned_continuing_verification',
        confirmed: 'im.wechat_bot_linked_notifications_go_to_the_account_used',
        binded_redirect: 'im.restored_the_locally_saved_wechat_binding',
      };
      if (!Object.hasOwn(messages, status)) return { problem: 'im.wechat_returned_an_unknown_scan_status_generate_a_new' };
      const view = { status, message: messages[status] };
      if (status === 'scaned_but_redirect') {
        if (typeof data.redirect_host !== 'string') return { problem: 'im.wechat_did_not_return_a_redirect_url' };
        return { ...view, redirect: 'https://' + data.redirect_host };
      }
      if (status === 'binded_redirect') {
        if (!previous) return { problem: 'im.wechat_reports_an_existing_binding_but_no_matching_local' };
        if ((data.ilink_bot_id !== undefined && data.ilink_bot_id !== previous.account) ||
            (data.ilink_user_id !== undefined && data.ilink_user_id !== previous.user))
          return { problem: 'im.the_binding_reported_by_wechat_does_not_match_the' };
        return { ...view, status: 'confirmed', restored: true };
      }
      if (status !== 'confirmed') return view;
      if (![data.ilink_bot_id, data.ilink_user_id, data.bot_token].every(value => typeof value === 'string' && value))
        return { problem: 'im.wechat_returned_incomplete_binding_information' };
      return { ...view, credentials: { account_id: data.ilink_bot_id, user_id: data.ilink_user_id,
        bot_token: data.bot_token, base_url: typeof data.baseurl === 'string' ? data.baseurl : undefined } };
    },
    async receive({ cursor, user, token }) {
      const data = await this.request({ path: '/ilink/bot/getupdates', body: { get_updates_buf: cursor, base_info } }, token);
      const error = failure(data);
      if (error) return error;
      let context;
      for (const item of Array.isArray(data.msgs) ? data.msgs : []) {
        if (item?.from_user_id === user && item.message_type === 1 && !item.group_id &&
            typeof item.context_token === 'string' && item.context_token) context = item.context_token;
      }
      return { cursor: data.get_updates_buf, context };
    },
    async send({ user, deliveryId, message, context, token }) {
      const text = messageText(message, 4000);
      const msg = { from_user_id: '', to_user_id: user, client_id: deliveryId, message_type: 2, message_state: 2,
        item_list: [{ type: 1, text_item: { text } }], ...(context === null ? {} : { context_token: context }) };
      const data = await this.request({ path: '/ilink/bot/sendmessage', body: { msg, base_info } }, token);
      if (context !== null && stale(data)) return { retryWithoutContext: true };
      return failure(data) ?? true;
    },
  };
})()
