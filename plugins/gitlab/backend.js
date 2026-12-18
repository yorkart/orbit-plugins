({
  *api(token, path, options = {}) {
    return yield { path: '/api/v4/' + path, headers: { 'private-token': token }, ...options };
  },
  project(repository) { return 'projects/' + encodeURIComponent(repository) + '/merge_requests'; },
  path(ref) { return this.project(ref.repository) + '/' + ref.number; },
  userId(user, identity) {
    return identity.legacy ? (user?.username || '').toLowerCase() : String(user?.id ?? '');
  },
  *identity({ token }) {
    const user = yield* this.api(token, 'user');
    return { id: String(user.id ?? ''), login: user.username };
  },
  *verify({ token, repository }) {
    const rows = yield* this.api(token, this.project(repository) + '?scope=all&per_page=1');
    return Array.isArray(rows);
  },
  *eachPage(token, path, consume, start = '1') {
    const seen = new Set();
    for (let page = Number(start); ; page++) {
      if (!Number.isSafeInteger(page) || page < 1) throw Error('Invalid page');
      const query = (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page;
      const { data: rows, next } = yield* this.api(token, path + query, { response: 'page' });
      if (!Array.isArray(rows) || rows.length && seen.has(rows[0].id)) throw Error('Invalid page');
      if (rows.length) seen.add(rows[0].id);
      const more = next ?? (rows.length === 100 ? String(page + 1) : '');
      if (more && (!rows.length || more !== String(page + 1))) throw Error('Invalid pagination');
      const action = consume.call(this, { rows, more, page });
      const proceed = typeof action === 'boolean' ? action : yield* action;
      if (proceed === false || !more) return;
    }
  },
  *details({ token, ref }) {
    const mr = yield* this.api(token, this.path(ref));
    if (mr.web_url?.toLowerCase().split(/[?#]/)[0].replace(/\/$/, '') !== ref.url) throw Error('Different MR');
    return mr;
  },
  *facts(input) {
    const mr = yield* this.details(input);
    if (!['opened', 'closed', 'merged'].includes(mr.state)) throw Error('Unknown MR state');
    return { url: mr.web_url, state: mr.state === 'opened' ? 'open' : 'closed',
      authorId: this.userId(mr.author, input.identity), branch: mr.source_branch || '',
      headRepository: mr.source_project_id && mr.source_project_id === mr.target_project_id ? input.ref.repository : '' };
  },
  event({ identity, bots, since }, ref, row, discussion) {
    const actor = row.author?.username, root = !discussion;
    const at = root ? row.created_at : row.updated_at ?? row.created_at;
    if (row.system || !actor || this.userId(row.author, identity) === identity.id || Date.parse(at) < Date.parse(since)) return;
    const text = root ? (row.title || '') + '\n\n' + (row.description || '') : String(row.body ?? '');
    const url = root ? ref.url : ref.url + '#note_' + row.id;
    return { number: ref.number, kind: root ? 'root' : 'note', nativeId: String(row.id ?? ''), ...(!root && { revision: at }),
      actor, human: row.author.bot !== true && !bots.includes(actor), at, text, url,
      address: { repository: ref.repository, issue: String(ref.number), url,
        ...(discussion && !discussion.individual_note && { discussion: String(discussion.id) }) },
      meta: { root, ...(discussion && { discussion: String(discussion.id) }) } };
  },
  *discussions(input, ref, checkpoint) {
    yield* this.eachPage(input.token, this.path(ref) + '/discussions', function* ({ rows, more }) {
      const events = [];
      for (const discussion of rows) {
        if (!Array.isArray(discussion.notes) || !discussion.id) throw Error('Invalid discussion');
        for (const note of discussion.notes) {
          const event = this.event(input, ref, note, discussion);
          if (event) events.push(event);
        }
      }
      yield checkpoint ? { publish: events, checkpoint: checkpoint(more) } : { publish: events, next: more };
    }, input.continuation);
  },
  *pollIntake(input) {
    const { repository, tracked, since, until, continuation } = input;
    const path = this.project(repository) + '?scope=all&state=all&order_by=created_at&sort=asc&updated_after=' + encodeURIComponent(since)
      + (until ? '&updated_before=' + encodeURIComponent(until) : '');
    const resume = continuation && JSON.parse(continuation);
    let failure;
    yield* this.eachPage(input.token, path, function* ({ rows, page }) {
      let start = 0;
      if (resume && page === resume.page) {
        start = rows.findIndex(row => row.iid === resume.iid);
        if (start < 0) {
          // A moved/deleted MR shifted the page boundary. Replay the bounded
          // window and let Orbit deduplicate previously published events.
          yield* this.pollIntake({ ...input, continuation: undefined });
          return false;
        }
        if (!resume.discussion) start++;
      }
      for (const root of rows.slice(start)) {
        const number = root.iid;
        const url = this.platform.webOrigin + '/' + repository + '/-/merge_requests/' + number;
        if (!Number.isSafeInteger(number) || number < 1 || root.web_url?.toLowerCase().replace(/\/$/, '') !== url) throw Error('Invalid MR');
        const ref = { repository, number, url };
        const discussion = resume?.iid === number ? resume.discussion : undefined;
        const checkpoint = next => failure ? undefined : JSON.stringify({ page, iid: number, discussion: next });
        const event = !discussion && this.event(input, ref, root);
        if (tracked.includes(url)) {
          yield { publish: event ? [event] : [], checkpoint: checkpoint('') };
        } else {
          if (event) yield { publish: [event] };
          try { yield* this.discussions({ ...input, continuation: discussion }, ref, checkpoint); }
          catch (error) { failure ??= error; }
        }
      }
    }, resume?.page);
    if (failure) throw failure;
    return [];
  },
  *pollPull(input) {
    const { ref, trackState } = input;
    // Report a merge even if another page must be retried using the previous cursor.
    try { yield* this.discussions(input, ref); }
    finally {
      if (trackState) {
        const mr = yield* this.details(input);
        if (mr.state === 'closed' || mr.state === 'merged') {
          const at = mr.state === 'merged' ? mr.merged_at : mr.closed_at;
          yield { publish: [{ number: ref.number, kind: 'close', nativeId: at, outcome: mr.state, actor: this.platform.id,
            human: false, at, text: ref.url + ' ' + mr.state }] };
        }
      }
    }
    return [];
  },
  *prepareReply({ token, ref, identity, marker, address }) {
    const path = this.path(ref);
    let found = false, sent = false;
    yield* this.eachPage(token, path + '/discussions', function ({ rows }) {
      for (const row of rows) {
        if (address.discussion && address.discussion !== row.id) continue;
        found = true;
        if (row.notes.some(note => this.userId(note.author, identity) === identity.id && String(note.body).includes(marker))) {
          sent = true;
          return false;
        }
      }
      return !(address.discussion && found);
    });
    if (sent) return 'sent';
    if (address.discussion && !found) return 'gone';
    return { path: path + (address.discussion ? '/discussions/' + encodeURIComponent(address.discussion) : '') + '/notes' };
  },
  *reply({ token, text, marker, plan }) {
    yield* this.api(token, plan.path, { method: 'POST', body: { body: text + '\n\n' + marker } });
    return true;
  },
  noticeTarget({ thread, address }) { return JSON.stringify([thread, address.discussion]); },
  message(row) { return row; },
  messageId(trigger) { return trigger.meta.root ? 'mr:' + trigger.meta.issue : String(trigger.meta.message_id ?? trigger.id); },
  references(trigger) {
    const urls = new Set();
    for (const match of trigger.text.matchAll(/https:\/\/[^/\s]+\/[\w./-]+\/-\/merge_requests\/[1-9]\d*\b|(?<![\w/])!(\d+)\b/gi)) {
      if (!match[1]) urls.add(match[0].toLowerCase());
      else if (trigger.source === this.platform.id) urls.add(this.platform.webOrigin + '/' + trigger.meta.repository + '/-/merge_requests/' + match[1]);
    }
    return [...urls];
  },
  context({ trigger, resource }) {
    const { repository, issue } = trigger.meta;
    if (this.platform.webOrigin + '/' + repository + '/-/merge_requests/' + issue !== trigger.threads[0]?.id) return;
    const prefix = this.platform.id + '/repos/' + repository + '/merge_requests/' + issue;
    if (resource === 'root' || resource === 'parent') return prefix;
    if (resource === 'thread') return prefix + '/notes/1';
  },
  resource({ resource }) {
    const match = /^\/repos\/([\w./-]+)\/merge_requests\/([1-9]\d*)(?:\/notes\/([1-9]\d{0,5}))?$/.exec(resource.slice(this.platform.id.length));
    if (match) return { resource, repository: match[1], number: Number(match[2]) };
  },
  *read(input) {
    const { token, ref, resource } = input, page = /\/notes\/(\d+)$/.exec(resource)?.[1];
    if (!page) {
      const mr = yield* this.details(input);
      return { status: 'ok', message: { id: 'mr:' + ref.number, from: mr.author?.username, at: mr.created_at,
        text: [mr.title, mr.description].join('\n'), url: ref.url, state: mr.state } };
    }
    const rows = yield* this.api(token, this.path(ref) + '/notes?sort=asc&order_by=created_at&per_page=20&page=' + page);
    return { status: 'ok', messages: rows.filter(note => !note.system).map(note => ({
      id: note.id, from: note.author?.username, at: note.created_at, text: note.body, bot: note.author?.bot === true,
      url: ref.url + '#note_' + note.id })),
      next_resource: rows.length === 20 ? resource.replace(/\d+$/, String(Number(page) + 1)) : null };
  }
})
