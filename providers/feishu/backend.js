(() => {
    // Only permissions used by this adapter may appear in diagnostics. Never echo arbitrary provider fields.
    const diagnosticScopes = new Set(['im:chat', 'im:chat:read', 'im:chat:readonly', 'im:chat.group_info:readonly', 'im:chat.members:read',
      'im:message', 'im:message:readonly', 'im:message:send_as_bot', 'im:message:send', 'im:message.reactions:write_only', 'im:message.history:readonly',
      'im:message.group_at_msg:readonly', 'im:message.group_msg', 'im:message.p2p_msg:readonly',
      'im:message.group_at_msg.include_bot:readonly', 'im:message.group_msg.include_bot:read']);

    /** Endpoint requirements are guidance, not a claim that the API identified a particular missing scope. */
    function permissionGuidance(method, path) {
      let required = '';
      if (method === 'GET' && /\/chats\/[^/]+\/members$/u.test(path)) {
        required = 'Enable im:chat.members:read (View chat members), or use an already granted equivalent: im:chat:readonly, im:chat or im:chat.group_info:readonly. Group-member selection and sync need this access; configured startup sync must succeed before live reception starts.';
      } else if (method === 'GET' && path === '/open-apis/im/v1/chats') {
        required = 'Check im:chat:read (View group information), or an equivalent: im:chat:readonly, im:chat or im:chat.group_info:readonly. Without it, chat selection and group-member sync are unavailable.';
      } else if (method === 'GET' && path === '/open-apis/im/v1/messages') {
        required = 'Check im:message:readonly (or im:message; legacy im:message.history:readonly also supports history). Group-chat history additionally requires im:message.group_msg. Missing history access does not stop live messages covered by the app\'s receive permissions.';
      } else if (method === 'GET' && /^\/open-apis\/im\/v1\/messages\/[^/]+$/u.test(path)) {
        required = 'Check im:message:readonly (or im:message) to read message content. Without it, tasks may lack earlier message context.';
      } else if (method === 'POST' && /\/messages\/[^/]+\/reactions$/u.test(path)) {
        required = 'Check im:message.reactions:write_only (or im:message) to acknowledge direct messages and group mentions with a reaction.';
      } else if (method === 'POST' && (path === '/open-apis/im/v1/messages' || /\/messages\/[^/]+\/reply$/u.test(path))) {
        required = 'Check im:message:send_as_bot (or im:message; legacy im:message:send also supports replies). Without it, the bot cannot send task replies.';
      }
      return `${required ? `${required} ` : ''}Check application permissions in Feishu Open Platform and publish the updated app version. If the scopes are already granted, check bot membership, app availability and external-group access.`;
    }

    /** Read only numeric API codes and known categories/scopes, never upstream messages or credentials. */
    function apiFailure({ args, outputs }) {
      if (args[0] !== 'api' || !['GET', 'POST'].includes(args[1] ?? '') || !/^\/open-apis\/[a-zA-Z0-9/_-]+$/u.test(args[2] ?? '')) return;
      for (const output of outputs) {
        if (output.length > 8192) continue;
        try {
          const envelope = object(JSON.parse(output));
          const error = object(envelope.error);
          if (envelope.ok !== false) continue;
          const code = typeof error.code === 'number' && Number.isSafeInteger(error.code) ? error.code : undefined;
          // The official CLI classifies missing app permissions as authorization (exit 3), not api (exit 1).
          if (error.type === 'authorization' || error.type === 'api' && [230027, 99991672].includes(code)) {
            const subtype = ['app_scope_not_applied', 'missing_scope', 'access_denied'].find(value => value === error.subtype);
            const scopes = Array.isArray(error.missing_scopes)
              ? [...new Set(error.missing_scopes.filter((scope) => typeof scope === 'string' && diagnosticScopes.has(scope)))] : [];
            const permission = permissionGuidance(args[1], args[2]);
            const message = `Feishu ${args[1]} ${args[2]} failed (${code === undefined ? '' : `API ${code}: `}authorization${subtype ? `/${subtype}` : ''}). ${permission}${scopes.length ? ` Permission scopes reported by Feishu: ${scopes.join(', ')}.` : ''}`;
            return { code, message, gone: false, category: 'authorization' };
          }
          if (error.type !== 'api' || code === undefined) continue;
          const invalid = error.subtype === 'invalid_parameters';
          const gone = code === 230011 || /withdrawn/iu.test(String(error.message ?? ''))
            || Math.floor(code / 100) === 2300 && /not found/iu.test(String(error.message ?? ''));
          return { code, message: `Feishu ${args[1]} ${args[2]} failed (API ${code}${invalid ? ': invalid_parameters' : ''}). ${invalid ? 'Check the request parameters.' : 'Check the app permissions, published version and API error code.'}`, gone, category: 'api' };
        } catch { /* Unstructured diagnostics stay private. */ }
      }
    }

    function object(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected object');
        return value;
    }
    function byteLength(value) {
        let size = 0;
        for (const char of value){
            const code = char.codePointAt(0);
            size += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
        }
        return size;
    }
    function queryString(values) {
        return Object.entries(values).map(([key, value])=>key + '=' + encodeURIComponent(value)).join('&');
    }
    class FeishuFormatError extends Error {
    }
    const field = (value, name)=>{
        if (typeof value !== 'string' || !value || value.length > 512) throw new FeishuFormatError(`Invalid Feishu ${name}`);
        return value;
    };
    function messageResource(value, fallbackChat) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return fallbackChat ?? '';
        const event = object(value);
        return [
            fallbackChat ?? event.chat_id,
            event.message_id
        ].filter((id)=>typeof id === 'string' && !!id).map((id)=>id.slice(0, 512)).join('/');
    }
    function images(text) {
        const keys = [...new Set(text.match(/\bimg_[a-zA-Z0-9_-]+\b/gu) ?? [])];
        return keys.length ? { images: keys } : {};
    }
    function contextMessage(row) {
        const sender = row.sender ?? {};
        let text = String(row.text ?? row.body?.content ?? '');
        try {
            const content = object(JSON.parse(text));
            text = typeof content.text === 'string' ? content.text : JSON.stringify(content);
        } catch { /* Plain text or a system message. */ }
        const timestamp = String(row.create_time ?? '');
        return { id: row.message_id, chat_id: row.chat_id, from: String(sender.open_bot_id ?? sender.id ?? ''),
            at: /^\d+$/u.test(timestamp) ? new Date(Number(timestamp)).toISOString() : timestamp,
            text, ...images(text), ...(sender.sender_type && sender.sender_type !== 'user' && {bot:true}),
            ...(row.deleted && {deleted:true}) };
    }
    function decodeMessage(value, account) {
        const event = object(value), id = field(event.message_id, 'message ID'), chat = field(event.chat_id, 'chat ID');
        const sender = field(event.sender_id, 'sender ID');
        if (sender === account.id || sender === account.app_id) return;
        if (![
            'p2p',
            'group'
        ].includes(String(event.chat_type)) || ![
            'user',
            'bot'
        ].includes(String(event.sender_type)) || typeof event.content !== 'string') throw new FeishuFormatError('Invalid Feishu event');
        const direct = event.chat_type === 'p2p';
        const mentions = Array.isArray(event.mentions) ? event.mentions.map(object) : [];
        const mentioned = mentions.some((mention)=>mention.id === account.id || mention.id === account.app_id);
        const thread = typeof event.thread_id === 'string' ? event.thread_id : '';
        const parent = String(event.parent_id || event.reply_to || '');
        const time = /^\d+$/u.test(String(event.create_time)) ? Number(event.create_time) : Date.parse(String(event.create_time));
        if (!Number.isFinite(time) || Math.abs(time) > 8.64e15) throw new FeishuFormatError('Invalid Feishu message time');
        const text = mentions.reduce((text, mention)=>typeof mention.key === 'string' && mention.key && typeof mention.name === 'string' ? text.replaceAll(mention.key, `@${mention.name}`) : text, event.content);
        return {
            id,
            chat,
            sender,
            direct,
            mentioned,
            thread,
            parent,
            time,
            text,
            ...images(text),
            root: typeof event.root_id === 'string' ? event.root_id : '',
            human: event.sender_type === 'user'
        };
    }
    function eventFor(message, { chat, direct, thread }) {
        if (message.chat_id && message.chat_id !== chat) throw new Error('Feishu history crossed the requested chat');
        if (thread && message.thread_id && message.thread_id !== thread) throw new Error('Feishu history crossed the requested topic');
        if (message.deleted === true) return;
        let content = object(message.body ?? {}).content ?? message.content ?? '';
        try {
            content = JSON.parse(String(content));
        } catch  {}
        const text = content !== null && typeof content === 'object' && !Array.isArray(content) ? object(content).text : undefined;
        const sender = object(message.sender);
        return {
            ...message,
            chat_id: chat,
            chat_type: direct ? 'p2p' : 'group',
            sender_id: sender.open_bot_id ?? sender.id ?? '',
            sender_type: sender.sender_type === 'user' ? 'user' : 'bot',
            thread_id: message.thread_id || thread || '',
            content: typeof content === 'string' ? content : typeof text === 'string' ? text : JSON.stringify(content) ?? ''
        };
    }
    class Fences {
        lines = [];
        spans = [];
        constructor(value){
            let open;
            let offset = 0;
            for (const line of value.match(/[^\n]*\n|[^\n]+$/gu) ?? []){
                const raw = line.replace(/[\r\n]+$/u, '');
                const trimmed = raw.replace(/^ */u, '');
                const marker = trimmed[0];
                if (raw.length - trimmed.length <= 3 && (marker === '`' || marker === '~')) {
                    const count = trimmed.match(/^(?:`+|~+)/u)[0].length;
                    if (open) {
                        if (marker === open.marker && count >= open.count && !trimmed.slice(count).trim()) {
                            this.spans.push({
                                start: open.start,
                                end: offset,
                                opener: open.opener,
                                closer: marker.repeat(open.count)
                            });
                            this.lines.push({
                                start: offset,
                                end: offset + line.length
                            });
                            open = undefined;
                        }
                    } else if (count >= 3 && (marker !== '`' || !trimmed.slice(count).includes('`'))) {
                        open = {
                            marker,
                            count,
                            start: offset + line.length,
                            opener: raw
                        };
                        this.lines.push({
                            start: offset,
                            end: offset + line.length
                        });
                    }
                }
                offset += line.length;
            }
            if (open) this.spans.push({
                start: open.start,
                end: value.length,
                opener: open.opener,
                closer: open.marker.repeat(open.count)
            });
        }
        fragment(value, start, end) {
            const before = this.spans.find((span)=>span.start <= start && start <= span.end && start > 0);
            let result = `${before ? `${before.opener}\n` : ''}${value.slice(start, end)}`;
            const after = this.spans.find((span)=>span.start <= end && end <= span.end);
            if (after) result += `${result.endsWith('\n') ? '' : '\n'}${after.closer}`;
            return result;
        }
    }
    function label(value) {
        return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/[\\[\]`*_!]/gu, '\\$&').replace(/[\r\n]/gu, ' ');
    }
    const plain = (content)=>({
            tag: 'div',
            text: {
                tag: 'plain_text',
                content
            }
        });
    function feishuCards(message, owner, deliveryId) {
        const maximum = 28000;
        const metadata = message.fields.map((field)=>field.url === null ? plain(`${field.label}：${field.value}`) : {
                tag: 'div',
                text: {
                    tag: 'lark_md',
                    content: `${label(field.label)}：[${label(field.value)}](${field.url})`
                }
            });
        const request = (body, index, total)=>({
                receive_id: owner,
                msg_type: 'interactive',
                content: JSON.stringify({
                    schema: '2.0',
                    config: {
                        update_multi: true,
                        width_mode: 'default'
                    },
                    header: {
                        title: {
                            tag: 'plain_text',
                            content: total === 1 ? message.title : `${message.title} · ${index}/${total}`
                        },
                        template: message.error ? 'red' : 'blue'
                    },
                    body: {
                        direction: 'vertical',
                        padding: '12px 12px 20px 12px',
                        elements: [
                            {
                                tag: 'column_set',
                                flex_mode: 'none',
                                columns: [
                                    {
                                        tag: 'column',
                                        width: 'weighted',
                                        weight: 1,
                                        background_style: 'grey-50',
                                        padding: '12px',
                                        elements: metadata
                                    }
                                ]
                            },
                            plain(message.body_label),
                            message.markdown ? {
                                tag: 'markdown',
                                content: body
                            } : plain(body)
                        ]
                    }
                }),
                uuid: total === 1 ? deliveryId : `${deliveryId}-${index}`
            });
        const size = (value)=>byteLength(JSON.stringify(value));
        const single = request(message.body, 1, 1);
        if (size(single) <= maximum) return [
            single
        ];
        const reserve = byteLength(message.body);
        const fits = (body)=>size(request(body, reserve, reserve)) <= maximum;
        if (!fits('')) throw new Error("Feishu notification metadata is too long for a card");
        const fences = new Fences(message.body);
        const fragments = [];
        let start = 0;
        while(start < message.body.length){
            const boundaries = [
                start
            ];
            let offset = start;
            let bytes = 0;
            for (const character of message.body.slice(start)){
                bytes += byteLength(character);
                if (bytes > maximum) break;
                offset += character.length;
                boundaries.push(offset);
            }
            let low = 0;
            let high = boundaries.length;
            while(low + 1 < high){
                const middle = Math.floor((low + high) / 2);
                if (fits(fences.fragment(message.body, start, boundaries[middle]))) low = middle;
                else high = middle;
            }
            let end = boundaries[low];
            if (end <= start) throw new Error("Feishu notification metadata leaves no room for the conclusion");
            if (end < message.body.length) {
                const fragment = message.body.slice(start, end);
                const paragraph = fragment.lastIndexOf('\n\n');
                const line = fragment.lastIndexOf('\n');
                if (paragraph >= 0 && paragraph + 2 >= fragment.length / 2) end = start + paragraph + 2;
                else if (line >= 0 && line + 1 >= fragment.length / 2) end = start + line + 1;
            }
            const delimiter = fences.lines.find((line)=>line.start < end && end < line.end);
            if (delimiter) end = delimiter.start;
            if (end <= start) throw new Error("A code fence line in the conclusion is too long to split");
            const fragment = fences.fragment(message.body, start, end);
            if (!fits(fragment)) throw new Error("A code fence in the conclusion is too long for a card");
            fragments.push(fragment);
            start = end;
        }
        return fragments.map((fragment, index)=>{
            const part = request(fragment, index + 1, fragments.length);
            if (size(part) > maximum) throw new Error("Feishu card exceeds size limit");
            return part;
        });
    }
    class CliError {
        constructor(fault) { this.fault = fault; }
    }
    const fail = (message, code = 'feishu_cli_failed') => { throw new CliError({ message, code }); };
    const api = {
        async command({ args, input }) {
            const result = await this.tool({ args, input });
            if (result.output.length > 4194304) fail('Feishu command output exceeds 4 MiB');
            if (result.ok) return result.output;
            const error = apiFailure({ args, outputs: [result.output, result.diagnostic] });
            if (error) throw new CliError(error);
            fail('Feishu command failed. Check the app credentials, permissions and network.');
        },
        async api({ path, body }) {
            const [route, query] = path.split('?');
            if (!/^\/open-apis\/[a-zA-Z0-9_/-]+$/u.test(route)) throw Error();
            const args = ['api', body === undefined ? 'GET' : 'POST', route, '--as', 'bot', '--format', 'json'];
            if (query) args.push('--params', JSON.stringify(Object.fromEntries(query.split('&').map(item =>
              item.split('=').map(value => decodeURIComponent(value.replace(/\+/gu, ' ')))))));
            if (body !== undefined) args.push('--data', '-');
            const output = await this.command({ args, input: JSON.stringify(body) });
            let result;
            try { result = object(JSON.parse(output.trim())); }
            catch { fail('Invalid Feishu CLI JSON response', 'feishu_invalid_response'); }
            if (result.ok !== true) {
                const error = apiFailure({ args, outputs: [output] });
                if (error) throw new CliError(error);
                fail('Feishu API request failed. Check the app permissions and published version.', 'feishu_api_failed');
            }
            if (!result.data || typeof result.data !== 'object' || Array.isArray(result.data))
                fail('Feishu CLI response is missing its API data', 'feishu_invalid_response');
            return { code: 0, data: result.data };
        },
        async setup({ app, secret }) {
            await this.command({ args: ['config','init','--app-id',app,'--app-secret-stdin','--lang','en'], input: secret + '\n' });
            await this.command({ args: ['config','strict-mode','bot','--global'] });
        },
        async authenticate({ config, secret }) {
            const appId = config.app_id;
            if (typeof appId !== 'string' || typeof secret !== 'string' || !/^[a-zA-Z0-9_]{1,128}$/u.test(appId) || !/^\S{1,512}$/u.test(secret))
                fail('Enter the App ID and App Secret.', 'configuration');
            const remote = await this.checkApp({appId,secret});
            await this.setup({app:appId,secret});
            const account = await this.identity({ config });
            if (JSON.stringify([appId,remote.id]) !== account.id) fail('Feishu bot identity changed during verification', 'configuration');
            return {state:'verified',account};
        },
        async checkApp({ appId, secret }) {
            const token = await this.http({ path: '/open-apis/auth/v3/tenant_access_token/internal', method: 'POST',
                body: { app_id: appId, app_secret: secret } });
            if (token.code !== 0) throw Error();
            const result = await this.http({ path: '/open-apis/bot/v3/info/',
                headers: { authorization: 'Bearer ' + field(token.tenant_access_token, 'access token') } });
            if (result.code !== 0) throw Error();
            return { id: field(result.bot.open_id, 'bot ID'), name: String(result.bot.app_name ?? '') };
        },
        async identity({ config: { app_id: app } }) {
            const status = await this.command({ args: ['auth','status'] });
            let parsed;
            try { parsed = object(JSON.parse(status.slice(status.indexOf('{')))); }
            catch { fail('Invalid Feishu authentication status'); }
            if (parsed.appId !== app || parsed.identities?.bot?.status !== 'ready')
                fail('Feishu bot authentication is not ready', 'configuration');
            if (!/strict-mode:\s*bot\b/u.test(await this.command({ args: ['config','strict-mode'] })))
                fail('Feishu CLI must use bot-only authentication', 'configuration');
            const { data: bot } = await this.api({ path: '/open-apis/bot/v3/info/' });
            return { id: JSON.stringify([app,field(bot.open_id, 'bot ID')]), name: String(bot.app_name ?? '') };
        },
        async attachment({ messageId, key }) {
            if (!/^om_[a-zA-Z0-9_-]+$/u.test(messageId) || !/^img_[a-zA-Z0-9_-]+$/u.test(key)) throw Error();
            const { bytes } = await this.tool({ args: ['im','+messages-resources-download','--message-id',messageId,
                '--file-key',key,'--type','image','--output','./image','--as','bot'], download: true });
            return { bytes };
        },
        async listen({ account }) {
            while (true) {
                const item = await this.watch({ args: ['event','consume','im.message.receive_v1','--as','bot'], ready: '[event] ready' });
                if (item.ready) await this.emit({ type: 'ready' });
                else {
                    const message = this.event({ value: item.event, account });
                    if (message && !message.problem) await this.emit({ type: 'message', message });
                    if (message?.problem) await this.emit({ type: 'invalid', reason: message.problem, resource: messageResource(item.event), chat: typeof item.event?.chat_id === 'string' ? item.event.chat_id : '', direct: item.event?.chat_type === 'p2p' });
                }
            }
        },
        event ({ value, account }) {
            try { return decodeMessage(value, account); }
            catch (error) { if (error instanceof CliError) throw error; return { problem: error.message }; }
        },
        async history ({ chat, direct, thread, start, end, cursor, account }) {
            const query = {
                container_id_type: thread ? 'thread' : 'chat',
                container_id: thread ?? chat,
                sort_type: 'ByCreateTimeAsc',
                page_size: '50'
            };
            if (!thread) {
                query.start_time = String(Math.floor(start / 1000));
                query.end_time = String(Math.ceil(end / 1000));
            }
            if (cursor) query.page_token = cursor;
            const { data } = await this.api({
                path: '/open-apis/im/v1/messages?' + queryString(query)
            });
            if (!Array.isArray(data.items)) return {
                problem: 'Invalid Feishu history response'
            };
            const items = data.items.map((message)=>{
                try {
                    const raw = eventFor(object(message), {
                        chat,
                        direct,
                        thread
                    });
                    if (!raw && typeof message.message_id === 'string') return {
                        deleted: message.message_id
                    };
                    if (!raw) throw new Error('Missing deleted message ID');
                    const event = decodeMessage(raw, account);
                    // Self messages are ignored by both live and history consumers.
                    return event ? { event } : undefined;
                } catch (error) {
                    return {
                        resource: messageResource(message, chat),
                        error: error.message
                    };
                }
            }).filter(item => item !== undefined);
            return {
                items,
                more: data.has_more === true,
                cursor: data.page_token
            };
        },
        cards ({ message, owner, deliveryId }) {
            try {
                return feishuCards(message, owner, deliveryId);
            } catch (error) {
                return {
                    problem: error.message
                };
            }
        },
        async send ({ message, deliveryId }) {
            const response = await this.api({
                path: '/open-apis/application/v6/applications/me?lang=zh_cn&user_id_type=open_id'
            });
            const { owner } = response.data.app;
            if (owner.type !== 2) return {
                problem: "The Feishu app owner is not an internal member. Configure an enterprise custom app bot."
            };
            if (typeof owner.owner_id !== 'string' || !/^ou_.+/.test(owner.owner_id)) return {
                problem: "Feishu did not return a valid owner Open ID"
            };
            const cards = this.cards({
                message,
                owner: owner.owner_id,
                deliveryId
            });
            if (cards.problem) return cards;
            for (const [index, body] of cards.entries()){
                if (index) await this.delay(250);
                try { await this.api({ path: '/open-apis/im/v1/messages?receive_id_type=open_id', body }); }
                catch { return { problem: 'Failed to send Feishu card (' + (index + 1) + '/' + cards.length + ')' }; }
            }
            return true;
        },
        async reply({ target, text, uuid }) {
            if (typeof text !== 'string') throw Error('Missing reply text');
            return this.deliver(target, 'reply', {
                msg_type: 'text', content: JSON.stringify({ text }), reply_in_thread: true, uuid
            });
        },
        async react({ target }) {
            return this.deliver(target, 'reactions', { reaction_type: { emoji_type: 'Get' } });
        },
        async deliver(target, action, body) {
            const path = '/open-apis/im/v1/messages/' + encodeURIComponent(target) + '/' + action;
            try {
                const { data } = await this.api({path, body});
                const { chat_id, thread_id, root_id } = data;
                return { status: 'sent', data: { chat_id, thread_id, root_id } };
            } catch (error) {
                if (!(error instanceof CliError)) throw error;
                const { code, gone, category } = error.fault;
                if (gone) return { status: 'gone' };
                if (action === 'reactions') {
                    if ([230110,231003,231004,231005,232009].includes(code)) return { status: 'gone' };
                    if (category === 'authorization' || code === 'feishu_permission_denied' ||
                        [231002,231008,231017,231018,231019,231020,231021,231022].includes(code)) return { status: 'ignored' };
                }
                throw error;
            }
        },
        async chats({ continuation }) {
            return this.page({ continuation });
        },
        async members({ chat, continuation }) {
            return this.page({ chat, continuation });
        },
        async page({ chat, continuation = {} }) {
            const members = !!chat && continuation.joined;
            const path = members ? '/open-apis/im/v1/chats/' + encodeURIComponent(chat) + '/members?member_id_type=open_id'
                : '/open-apis/im/v1/chats?user_id_type=open_id';
            const resource = path + '&page_size=100' + (continuation.cursor ? '&page_token=' + encodeURIComponent(continuation.cursor) : '');
            const { data } = await this.api({ path: resource });
            if (!Array.isArray(data.items)) return { problem: 'Invalid Feishu list response' };
            const found = !!continuation.found || !!chat && !members && data.items.some(item => item.chat_id === chat);
            if (chat && !members && !data.has_more) return found ? { items: [], continuation: { joined: true } }
                : { problem: 'Choose a chat the bot has joined' };
            const items = chat && !members ? [] : data.items.map(item => {
                const id = field(members ? item.member_id : item.chat_id, 'ID');
                return { id, name: String(item.name ?? id) };
            });
            return { items, ...(data.has_more && { continuation: { joined: !!members, found, cursor: field(data.page_token,'page cursor') } }) };
        },
        async context ({ meta, at, part, cursor, continuation }) {
            const request = (path)=>this.api({
                    path
                });
            const message = part === 'root' ? meta.root : part === 'parent' ? meta.parent : meta.message_id;
            if (part === 'thread' || part === 'around') {
                let thread = String(continuation?.thread ?? meta.thread_id ?? '');
                if (part === 'thread' && !thread) {
                    const root = object(await request(`/open-apis/im/v1/messages/${encodeURIComponent(String(meta.root))}`));
                    const items = object(root.data ?? {}).items;
                    thread = Array.isArray(items) && items[0] ? String(object(items[0]).thread_id ?? '') : '';
                    if (thread) return { continuation: { thread } };
                }
                if (part === 'thread' && !thread) return {
                    status: 'unavailable',
                    code: 'thread_unavailable',
                    reason: 'This Feishu message does not expose a thread ID; use root, parent or around'
                };
                const query = {
                    container_id_type: part === 'thread' ? 'thread' : 'chat',
                    container_id: part === 'thread' ? thread : String(meta.chat_id),
                    page_size: '20',
                    sort_type: part === 'thread' ? 'ByCreateTimeAsc' : 'ByCreateTimeDesc'
                };
                if (part === 'around') query.end_time = String(Math.floor(Date.parse(at) / 1000) + 1);
                if (cursor) query.page_token = cursor;
                const result = object(await request(`/open-apis/im/v1/messages?${queryString(query)}`));
                if (result.code !== 0) return {
                    status: 'unavailable',
                    reason: `Feishu context read failed (${String(result.code)})`
                };
                const data = object(result.data ?? {});
                const items = Array.isArray(data.items) ? data.items.map(object) : [];
                return {
                    status: 'ok',
                    messages: items.map(contextMessage),
                    next: data.has_more && data.page_token ? String(data.page_token) : null
                };
            }
            if (!message) return {
                status: 'unavailable',
                reason: 'This message has no parent'
            };
            const result = object(await request(`/open-apis/im/v1/messages/${encodeURIComponent(String(message))}`));
            if (result.code !== 0) return {
                status: 'unavailable',
                reason: `Feishu read failed (${String(result.code)})`
            };
            const data = object(result.data ?? {});
            const items = Array.isArray(data.items) ? data.items.map(object) : [];
            return {
                status: 'ok',
                messages: items.map(contextMessage),
                next: null
            };
        }
    };
    // Only the public entry point translates sanitized failures to a result.
    return Object.fromEntries(Object.keys(api).map(key => [key, async function (input) {
        const local = Object.assign(Object.create(this), api);
        if (input?.account && input.config) {
            const [app_id,id] = JSON.parse(input.account.id);
            if (app_id !== input.config.app_id) throw Error();
            input.account = {app_id,id};
        }
        try { return await api[key].call(local, input); }
        catch (error) {
            if (error instanceof CliError) return { fault: error.fault };
            throw error;
        }
    }]));
})()
