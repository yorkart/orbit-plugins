import { connector } from '../../shared/connector.js';
import { ImFailure, assertImEventSize, isImMessage, maxImIdLength, maxImAttachments, imAttachmentChunkBytes, isImAttachmentRead, isImAttachmentChunk } from '@yorkart/orbit-sdk/im-events';
import { client, listen, RetryRead } from './client.js';

const methods = (() => {
    // Only permissions used by this adapter may appear in diagnostics. Never echo arbitrary provider fields.
    const diagnosticScopes = new Set(['im:resource', 'im:chat', 'im:chat:read', 'im:chat:readonly', 'im:chat.group_info:readonly', 'im:chat.members:read',
      'im:message', 'im:message:readonly', 'im:message:send_as_bot', 'im:message:send', 'im:message.reactions:write_only', 'im:message.history:readonly',
      'im:message.group_at_msg:readonly', 'im:message.group_msg', 'im:message.p2p_msg:readonly',
      'im:message.group_at_msg.include_bot:readonly', 'im:message.group_msg.include_bot:read']);

    /** Endpoint requirements are guidance, not a claim that the API identified a particular missing scope. */
    function permissionGuidance(method, path) {
      let required = '';
      if (method === 'GET' && path.includes('/resources/')) {
        required = 'Check im:resource to read message attachments.';
      } else if (method === 'GET' && /\/chats\/[^/]+\/members$/u.test(path)) {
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
    function apiFailure(method, path, result) {
        const code = Number.isSafeInteger(result?.code) ? result.code : undefined;
        if (path.includes('/tenant_access_token/'))
            throw new ImFailure('configuration', 'Could not verify the Feishu App ID and App Secret.');
        if (code === undefined) throw new ImFailure('invalid', 'Invalid Feishu API response');
        const authorization = [230027, 99991672].includes(code);
        const violations = result?.error?.permission_violations;
        const scopes = Array.isArray(violations)
            ? [...new Set(violations.map(item => item?.subject).filter(scope => diagnosticScopes.has(scope)))] : [];
        const guidance = authorization ? permissionGuidance(method, path) : 'Check the application credentials, permissions and published version.';
        const message = 'Feishu ' + method + ' ' + path + ' failed' + (code ? ' (API ' + code + ')' : '') + '. ' + guidance
            + (scopes.length ? ' Permission scopes reported by Feishu: ' + scopes.join(', ') + '.' : '');
        const gone = code === 230011 || !authorization && Math.floor(code / 100) === 2300 && /withdrawn|not found/iu.test(String(result?.msg ?? ''));
        const category = gone ? 'gone' : authorization ? 'authorization' :
            [99991661,99991663,99991668].includes(code) ? 'credentials' : 'api';
        throw new ImFailure(category, message, { code, retryable: category === 'api' });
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
    function resource(value) {
        if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,512}$/u.test(value)) throw Error('Invalid Feishu resource');
        return value;
    }
    class FeishuFormatError extends Error {
    }
    const field = (value, name)=>{
        if (typeof value !== 'string' || !value || value.length > maxImIdLength) throw new FeishuFormatError(`Invalid Feishu ${name}`);
        return value;
    };
    function messageResource(value, fallbackChat) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return fallbackChat ?? '';
        const event = object(value);
        return [
            fallbackChat ?? event.chat_id,
            event.message_id
        ].filter((id)=>typeof id === 'string' && !!id).map((id)=>id.slice(0, maxImIdLength)).join('/');
    }
    // The same serialized message content arrives over WebSocket, history and context reads.
    // A video can carry an image_key for its poster. Fetch the actual file.
    const kinds = new Map([['img','image'], ['image','image'], ['file','file'],
        ['audio','audio'], ['media','video'], ['video','video']]);
    const validKey = (kind, id) => typeof id === 'string' && id.length <= maxImIdLength &&
        (kind === 'image' ? /^img_[a-zA-Z0-9_-]+$/u : /^file_[a-zA-Z0-9_-]+$/u).test(id);
    function messageContent(row) {
        let data = row.body?.content ?? row.content ?? row.text ?? '';
        try { data = JSON.parse(String(data)); } catch { /* Plain text. */ }
        if (typeof data === 'string') return { text: data };
        const attachments = new Map();
        function add(node, kind) {
            const id = kind === 'image' ? node.image_key : node.file_key;
            if (!validKey(kind, id)) return '[Attachment unavailable]';
            if (attachments.has(id)) return '';
            if (attachments.size >= maxImAttachments) return '[Attachment unavailable]';
            const name = typeof node.file_name === 'string' && node.file_name.replace(/[\x00-\x1f\x7f]/gu, '').slice(0, maxImIdLength);
            const size = node.file_size ?? node.size;
            const mimeType = node.mime_type;
            attachments.set(id, { id, kind, ...(name && { name }),
                ...(/^\d+$/u.test(String(size)) && Number.isSafeInteger(Number(size)) && { size:Number(size) }),
                ...(typeof mimeType === 'string' && mimeType.length <= maxImIdLength &&
                    /^[a-z0-9][\w.+-]*\/[a-z0-9][\w.+-]*$/iu.test(mimeType) && { mimeType }) });
            return '';
        }
        const post = data?.zh_cn ?? data?.en_us ?? data;
        let text;
        if (Array.isArray(post?.content) && post.content.every(Array.isArray)) {
            const lines = post.content.map(line => line.map(node => {
                if (node?.tag === 'at') return node.user_id ?? node.user_name ?? '';
                if (kinds.has(node?.tag)) return add(node, kinds.get(node.tag));
                if (node?.tag === 'a') return [node.text,node.href].filter(Boolean).join(' ');
                return node?.text ?? JSON.stringify(node);
            }).join(''));
            text = [post.title,...lines].filter(Boolean).join('\n');
        } else {
            const type = row.message_type ?? row.msg_type ?? (data?.file_key ? 'file' : data?.image_key ? 'image' : '');
            if (kinds.has(type)) text = [data?.text,add(data ?? {},kinds.get(type))].filter(Boolean).join('\n');
            else text = typeof data?.text === 'string' ? data.text : JSON.stringify(data) ?? '';
        }
        return attachments.size ? { text: text.trimEnd(), attachments: [...attachments.values()] } : { text };
    }
    function contextMessage(row) {
        const sender = row.sender ?? {};
        const content = messageContent(row);
        const timestamp = String(row.create_time ?? '');
        return { id: row.message_id, chat_id: row.chat_id, from: String(sender.open_bot_id ?? sender.id ?? ''),
            at: /^\d+$/u.test(timestamp) ? new Date(Number(timestamp)).toISOString() : timestamp,
            ...content, ...(sender.sender_type && sender.sender_type !== 'user' && {bot:true}),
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
        ].includes(String(event.sender_type))) throw new FeishuFormatError('Invalid Feishu event');
        const direct = event.chat_type === 'p2p';
        const mentions = Array.isArray(event.mentions) ? event.mentions.map(object) : [];
        const mentioned = mentions.some((mention)=>mention.id === account.id || mention.id === account.app_id);
        const thread = typeof event.thread_id === 'string' ? event.thread_id : '';
        const parent = String(event.parent_id || event.reply_to || '');
        const time = /^\d+$/u.test(String(event.create_time)) ? Number(event.create_time) : Date.parse(String(event.create_time));
        if (!Number.isFinite(time) || Math.abs(time) > 8.64e15) throw new FeishuFormatError('Invalid Feishu message time');
        const content = messageContent(event);
        const text = mentions.reduce((text, mention)=>typeof mention.key === 'string' && mention.key && typeof mention.name === 'string' ? text.replaceAll(mention.key, `@${mention.name}`) : text, content.text);
        const result = {
            id,
            chat,
            sender,
            direct,
            mentioned,
            thread,
            parent,
            time,
            ...content,
            text,
            root: typeof event.root_id === 'string' ? event.root_id : '',
            human: event.sender_type === 'user'
        };
        assertImEventSize({ type: 'message', message: result });
        if (!isImMessage(result)) throw new FeishuFormatError('Invalid Feishu message');
        return result;
    }
    function eventFor(message, { chat, direct, thread }) {
        if (message.chat_id && message.chat_id !== chat) throw new Error('Feishu history crossed the requested chat');
        if (thread && message.thread_id && message.thread_id !== thread) throw new Error('Feishu history crossed the requested topic');
        if (message.deleted === true) return;
        const sender = object(message.sender);
        return {
            ...message,
            chat_id: chat,
            chat_type: direct ? 'p2p' : 'group',
            sender_id: sender.open_bot_id ?? sender.id ?? '',
            mentions: Array.isArray(message.mentions) ? message.mentions.map(m => ({ ...m, id: m?.id?.open_id ?? m?.id })) : [],
            sender_type: sender.sender_type === 'user' ? 'user' : 'bot',
            thread_id: message.thread_id || thread || ''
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
    const api = {
        async authenticate({ config, secret }) {
            if (typeof config.app_id !== 'string' || !/^[a-zA-Z0-9_]{1,128}$/u.test(config.app_id) || typeof secret !== 'string' || !/^\S{1,512}$/u.test(secret))
                throw new ImFailure('configuration', 'Enter the App ID and App Secret.');
            return { state: 'verified', account: await this.identity({ config }) };
        },
        async identity({ config: { app_id: app } }) {
            const { bot } = await this.client.request({ url: '/open-apis/bot/v3/info/', method: 'GET' });
            return { id: JSON.stringify([app,field(bot.open_id, 'bot ID')]), name: String(bot.app_name ?? '') };
        },
        async readAttachment(input) {
            if (!isImAttachmentRead(input)) throw new ImFailure('invalid', 'Invalid attachment request');
            const { messageId, attachment: { id, kind }, offset } = input;
            const image = kind === 'image';
            if (!/^om_[a-zA-Z0-9_-]+$/u.test(messageId) || !validKey(kind,id))
                throw new ImFailure('invalid', 'Invalid Feishu resource');
            const file = await this.client.im.messageResource.get({
                path: { message_id:messageId, file_key:id }, params: { type:image ? 'image' : 'file' },
            }, image ? {} : {headers:{Range:`bytes=${offset}-${offset + imAttachmentChunkBytes - 1}`}});
            const { chunk } = file.getReadableStream();
            if (!isImAttachmentChunk(chunk, offset)) throw new ImFailure('invalid', 'Incomplete Feishu attachment');
            return chunk;
        },
        async listen(input) {
            await listen(this, input, apiFailure, async ({ message, sender }) => {
                let decoded;
                try {
                    if (!['group','p2p'].includes(message.chat_type) || !['user','app','bot'].includes(sender.sender_type))
                        throw Error('Invalid Feishu event');
                    const value = eventFor({ ...message, sender: { sender_type: sender.sender_type,
                        id: sender.sender_id?.open_id ?? sender.sender_id?.app_id } },
                        { chat: message.chat_id, direct: message.chat_type === 'p2p' });
                    decoded = decodeMessage(value, input.account);
                } catch (error) {
                    if (error instanceof RangeError) throw error;
                    await this.emit({ type: 'invalid', reason: 'Invalid Feishu event', resource: messageResource(message),
                        chat: typeof message?.chat_id === 'string' ? message.chat_id : '', direct: message?.chat_type === 'p2p' });
                    return;
                }
                if (decoded) await this.emit({ type: 'message', message: decoded });
            });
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
            const { data } = await this.client.im.message.list({ params: query });
            if (!Array.isArray(data.items)) throw new ImFailure('invalid', 'Invalid Feishu history response');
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
                    if (error instanceof RangeError) throw error;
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
        async send ({ message, deliveryId }) {
            const response = await this.client.application.application.get({
                path: { app_id: 'me' }, params: { lang: 'zh_cn', user_id_type: 'open_id' },
            });
            const { owner } = response.data.app;
            if (owner.type !== 2) throw new ImFailure('invalid', "The Feishu app owner is not an internal member. Configure an enterprise custom app bot.");
            if (typeof owner.owner_id !== 'string' || !/^ou_.+/.test(owner.owner_id)) throw new ImFailure('invalid', "Feishu did not return a valid owner Open ID");
            let cards;
            try { cards = feishuCards(message, owner.owner_id, deliveryId); }
            catch (error) { throw new ImFailure('invalid', error.message); }
            for (const [index, body] of cards.entries()){
                if (index) await this.delay(250);
                try { await this.client.im.message.create({ params: { receive_id_type: 'open_id' }, data: body }); }
                catch (error) { if (error instanceof ImFailure) throw error; throw new ImFailure('invalid', 'Failed to send Feishu card (' + (index + 1) + '/' + cards.length + ')'); }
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
            const request = { path: { message_id: resource(target) }, data: body };
            try {
                const { data } = action === 'reply' ? await this.client.im.message.reply(request)
                    : await this.client.im.messageReaction.create(request);
                const { chat_id, thread_id, root_id } = data;
                return { status: 'sent', data: { chat_id, thread_id, root_id } };
            } catch (error) {
                if (!(error instanceof ImFailure)) throw error;
                const { code, category } = error.info;
                if (category === 'gone') return { status: 'gone' };
                if (action === 'reactions') {
                    if ([230110,231003,231004,231005,232009].includes(code)) return { status: 'gone' };
                    if (category === 'authorization' ||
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
            const params = { page_size: 100, page_token: continuation.cursor };
            const { data } = members
                ? await this.client.im.chatMembers.get({ path: { chat_id: resource(chat) }, params: { ...params, member_id_type: 'open_id' } })
                : await this.client.im.chat.list({ params: { ...params, user_id_type: 'open_id' } });
            if (!Array.isArray(data.items)) throw new ImFailure('invalid', 'Invalid Feishu list response');
            const found = !!continuation.found || !!chat && !members && data.items.some(item => item.chat_id === chat);
            if (chat && !members && !data.has_more) {
                if (!found) throw new ImFailure('configuration', 'Choose a chat the bot has joined');
                return { items: [], continuation: { joined: true } };
            }
            const items = chat && !members ? [] : data.items.map(item => {
                const id = field(members ? item.member_id : item.chat_id, 'ID');
                return { id, name: String(item.name ?? id) };
            });
            return { items, ...(data.has_more && { continuation: { joined: !!members, found, cursor: field(data.page_token,'page cursor') } }) };
        },
        async context ({ meta, at, part, cursor, continuation }) {
            const get = id => this.client.im.message.get({ path: { message_id: resource(id) } });
            const message = part === 'root' ? meta.root : part === 'parent' ? meta.parent : meta.message_id;
            if (part === 'thread' || part === 'around') {
                let thread = String(continuation?.thread ?? meta.thread_id ?? '');
                if (part === 'thread' && !thread) {
                    const root = object(await get(meta.root));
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
                const result = object(await this.client.im.message.list({ params: query }));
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
            const result = object(await get(message));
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
    const reads = new Set(['readAttachment', 'chats', 'members', 'history', 'context']);
    const operations = Object.keys(api).filter(key => !['deliver', 'page'].includes(key));
    return Object.fromEntries(operations.map(key => [key, async function (input) {
        const local = Object.assign(Object.create(this), api);
        if (input?.account && input.config) {
            const [app_id,id] = JSON.parse(input.account.id);
            if (app_id !== input.config.app_id) throw Error();
            input.account = {app_id,id};
        }
        const invoke = retryRead => {
            if (key !== 'listen') local.client = client(this, input, apiFailure,
                key === 'authenticate' || key === 'identity', retryRead);
            return api[key].call(local, input);
        };
        try { return await invoke(reads.has(key)); }
        catch (error) {
            if (!(error instanceof RetryRead)) throw error;
            return invoke(false);
        }
    }]));
})()

export default connector(methods);
