({
  *api(token, path, options = {}) {
    return yield { path: '/' + path, headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28' }, ...options };
  },
  userId(user, identity) {
    if (identity?.legacy) return (user?.login || '').toLowerCase();
    return Number.isSafeInteger(user?.id) && user.id > 0 ? String(user.id) : '';
  },
  *identity({ token }) {
    const user = yield* this.api(token, 'user');
    return { id: this.userId(user), login: user?.login };
  },
  *verify({ token, repository }) {
    const root = 'repos/' + repository;
    const repo = yield* this.api(token, root, { probe: 'repository' });
    if (!repo || !('default_branch' in repo)) return false;
    for (const [path, probe] of [['issues', 'Issues'], ['issues/comments', 'Issue comments'], ['pulls/comments', 'PR review comments']]) {
      const rows = yield* this.api(token, root + '/' + path + '?per_page=1', { probe });
      if (!Array.isArray(rows)) return false;
    }
    if (!repo.default_branch) return { intake: true, checks: 'no_branch' };
    const path = root + '/commits/' + encodeURIComponent(repo.default_branch) + '/check-runs?per_page=1';
    const checks = yield* this.api(token, path, { response: 'checks', probe: 'CI checks' });
    if (checks === null) return { intake: true, checks: 'unavailable' };
    if (repo.size === 0 && checks.missing) {
      const branches = yield* this.api(token, root + '/branches?per_page=1', { probe: 'branches' });
      if (Array.isArray(branches) && !branches.length) return { intake: true, checks: 'no_branch' };
    }
    return Array.isArray(checks.check_runs) && { intake: true, checks: 'verified' };
  },
  *pages(token, path, checks = false) {
    const rows = [];
    for (let page = 1; page <= 20; page++) {
      const data = yield* this.api(token, path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page,
        checks ? { response: 'checks' } : {});
      if (checks && data === null) return [];
      const items = checks ? data.check_runs : data;
      if (!Array.isArray(items)) throw Error('Expected a list');
      rows.push(...items);
      if (items.length < 100) return rows;
    }
    throw Error('Too many results');
  },
  *facts({ token, identity, ref }) {
    const pr = yield* this.api(token, 'repos/' + ref.repository + '/pulls/' + ref.number);
    return { url: pr.html_url, state: pr.state, authorId: this.userId(pr.user, identity),
      branch: pr.head?.ref || '', headRepository: (pr.head?.repo?.full_name || '').toLowerCase() };
  },
  event({ repository, identity }, value, number, root, issue) {
    const login = value.user?.login;
    if (!login || this.userId(value.user, identity) === identity.id) return;
    const text = (root ? (value.title || '') + '\n\n' : '') + (value.body || '');
    const kind = root ? 'root' : value.node_kind || (value.pull_request_url ? 'review-comment' : 'comment');
    const at = root ? value.created_at || value.updated_at : value.updated_at || value.created_at;
    const url = value.html_url || '';
    return { number, issue, kind, nativeId: String(value.id ?? ''), ...(!root && { revision: at }),
      actor: login, human: value.user.type === 'User', at, text, url, meta: { root },
      mentioned: !!text.toLowerCase().match(/@[a-z\d][a-z\d_-]*/g)?.includes('@' + identity.login.toLowerCase()),
      address: { issue: String(number), repository, url, ...(value.in_reply_to_id && { discussion: String(value.in_reply_to_id) }) } };
  },
  *pollIntake(input) {
    const { token, repository, since } = input;
    const base = 'repos/' + repository + '/', suffix = 'sort=updated&direction=asc&since=' + encodeURIComponent(since);
    const issues = yield* this.pages(token, base + 'issues?state=all&' + suffix);
    const comments = yield* this.pages(token, base + 'issues/comments?' + suffix);
    const reviews = yield* this.pages(token, base + 'pulls/comments?' + suffix);
    const pulls = new Map(issues.map(row => [Number(row.number), !!row.pull_request]));
    const events = issues.map(row => this.event(input, row, Number(row.number), true, !row.pull_request)).filter(Boolean);
    try {
      for (const row of [...comments, ...reviews]) {
        const number = Number((row.issue_url || row.pull_request_url || '').split('/').pop());
        if (!Number.isSafeInteger(number) || number <= 0) continue;
        if (!pulls.has(number)) pulls.set(number, !!row.pull_request_url || /\/pull\/[1-9]\d*/.test(row.html_url || '')
          || !!(yield* this.api(token, base + 'issues/' + number)).pull_request);
        const event = this.event(input, row, number, false, !pulls.get(number));
        if (event) events.push(event);
      }
    } finally {
      for (let i = 0; i < events.length; i += 100) yield { publish: events.slice(i, i + 100) };
    }
    return [];
  },
  *pollPull(input) {
    const { token, ref, since, until, intakeSince, trackState, access } = input;
    const { repository, number } = ref, base = 'repos/' + repository + '/';
    if (!intakeSince || Date.parse(intakeSince) > Date.parse(since)) {
      for (const kind of ['issues', 'pulls']) {
        const rows = yield* this.pages(token, base + kind + '/' + number + '/comments?since=' + encodeURIComponent(since));
        yield { publish: rows.map(row => this.event(input, row, number, false, false)).filter(Boolean) };
      }
    }
    const reviews = yield* this.pages(token, base + 'pulls/' + number + '/reviews');
    yield { publish: reviews.filter(row => typeof row.submitted_at === 'string').map(row => this.event(input,
      { ...row, updated_at: row.submitted_at, body: row.state + '\n' + (row.body || ''), node_kind: 'review' }, number, false, false)).filter(Boolean) };
    if (!trackState) return [];
    const pr = yield* this.api(token, base + 'pulls/' + number);
    const sha = pr.head.sha;
    const checks = access.checks === 'unavailable' ? [] :
      yield* this.pages(token, base + 'commits/' + encodeURIComponent(sha) + '/check-runs', true);
    const events = checks.map(check => ({ number, kind: 'check', nativeId: String(check.id), revision: JSON.stringify([check.status, check.conclusion]),
      actor: check.app?.slug || 'ci', human: false, at: check.completed_at || check.started_at || until,
      text: JSON.stringify({ check: check.name, status: check.status, conclusion: check.conclusion, sha, url: check.html_url }),
      meta: { check: true } }));
    if (pr.state === 'closed') {
      const outcome = pr.merged_at ? 'merged' : 'closed';
      events.push({ number, kind: 'close', nativeId: pr.closed_at, outcome, actor: this.platform.id, human: false,
        at: pr.closed_at, text: ref.url + ' ' + outcome });
    }
    return events;
  },
  discussion(repository, issue, url) {
    if (!url?.toLowerCase().startsWith(this.platform.webOrigin + '/')) return;
    const match = /^https:\/\/[^/\s]+\/([^/?#]+\/[^/?#]+)\/pull\/([1-9]\d*)\/?(?:\?[^#]*)?#discussion_r([1-9]\d*)$/i.exec(url || '');
    if (match && match[1].toLowerCase() === repository && match[2] === String(issue)) return match[3];
  },
  noticeTarget({ address, thread }) {
    const { repository, issue, url } = address;
    const comment = this.discussion(repository, issue, url);
    return JSON.stringify([repository && issue ? this.platform.webOrigin + '/' + repository + '/pull/' + issue : thread, comment && (address.discussion || comment)]);
  },
  *prepareReply({ token, identity, ref, marker, address }) {
    const { repository, number } = ref;
    const base = 'repos/' + repository + '/';
    let path = base + 'issues/' + number + '/comments', root;
    const discussion = this.discussion(repository, number, address.url);
    if (discussion) {
      const comment = yield* this.api(token, base + 'pulls/comments/' + discussion, { response: 'optional' });
      if (comment) { root = String(comment.in_reply_to_id || comment.id); path = base + 'pulls/' + number + '/comments'; }
    }
    const rows = yield* this.pages(token, path);
    if (rows.some(row => this.userId(row.user, identity) === identity.id && (!root || String(row.in_reply_to_id) === root)
      && String(row.body).includes(marker))) return 'sent';
    return { path: root ? path + '/' + root + '/replies' : path, inline: !!root };
  },
  *reply({ token, text, marker, plan }) {
    yield* this.api(token, plan.path, { method: 'POST', body: { body: text + '\n\n' + marker } });
    return true;
  },
  references(primary) {
    const urls = new Set();
    for (const match of primary.text.matchAll(/https:\/\/[^/\s]+\/([a-z\d-]+\/[\w.-]+)\/(issues|pull)\/(\d+)\b|(?<![\w/])#(\d+)\b/gi)) {
      if (match[1] && !match[0].toLowerCase().startsWith(this.platform.webOrigin + '/')) continue;
      const repository = match[1] || (primary.source === this.platform.id && primary.meta.repository);
      if (!repository) continue;
      for (const kind of ['issues', 'pull']) {
        if (match[2] && match[2].toLowerCase() !== kind) continue;
        urls.add(this.platform.webOrigin + '/' + repository.toLowerCase() + '/' + kind + '/' + (match[3] || match[4]));
      }
    }
    return [...urls];
  },
  messageId(trigger) {
    if (trigger.meta.root) return 'issue:' + (trigger.meta.issue ?? trigger.threads[0]?.id);
    return String(trigger.meta.message_id ?? /#(?:issuecomment-|discussion_r|pullrequestreview-)(\d+)$/.exec(trigger.url || '')?.[1] ?? trigger.id);
  },
  message(row) {
    const user = row.user || {}, root = row.number != null, text = String(row.text ?? row.body ?? '');
    return { id: root ? 'issue:' + row.number : row.message_id ?? row.id, from: row.from ?? user.id ?? user.login,
      at: row.at ?? row.created_at ?? row.submitted_at, text: root && row.title ? row.title + '\n' + text : text,
      bot: row.bot || user.type === 'Bot', deleted: row.deleted || row.deleted_at };
  },
  context({ trigger, resource }) {
    const number = trigger.meta.issue ?? trigger.threads[0]?.id;
    if (!/^[1-9]\d*$/.test(number) || !['root', 'parent', 'thread'].includes(resource)) return;
    const prefix = trigger.meta.repository ? this.platform.id + '/repos/' + trigger.meta.repository : this.platform.id;
    if (/#discussion_r\d+$/.test(trigger.url || '')) return prefix + '/pulls/' + number + '/thread/' + this.messageId(trigger);
    return prefix + '/issues/' + number + (resource === 'thread' ? '/comments/1' : '');
  },
  resource({ resource, repositories }) {
    if (repositories.length === 1 && /^\/(issues|pulls)\//.test(resource.slice(this.platform.id.length)))
      resource = resource.replace(this.platform.id + '/', this.platform.id + '/repos/' + repositories[0] + '/');
    const match = /^\/repos\/([^/]+\/[^/]+)\/(issues|pulls)\/([1-9]\d*)(?:\/.*)?$/.exec(resource.slice(this.platform.id.length));
    if (match) return { resource, repository: match[1], number: Number(match[3]), issue: match[2] === 'issues' };
  },
  *read({ token, resource, ref, access }) {
    const prefix = this.platform.id + '/repos/' + ref.repository, base = 'repos/' + ref.repository + '/';
    const path = resource.slice(prefix.length + 1);
    const normal = /^(issues|pulls)\/([1-9]\d*)(?:\/(comments|reviews)\/([1-9]\d*))?$/.exec(path);
    if (normal) {
      if (!normal[3]) return { status: 'ok', message: yield* this.api(token, base + path) };
      const rows = yield* this.api(token, base + normal[1] + '/' + normal[2] + '/' + normal[3] + '?per_page=20&page=' + normal[4]);
      return { status: 'ok', messages: rows.map(row => ({ id: row.id, from: row.user?.login, at: row.created_at ?? row.submitted_at,
        text: row.body, reply_to: row.in_reply_to_id, path: row.path, line: row.line, url: row.html_url, bot: row.user?.type !== 'User' })),
        next_resource: rows.length === 20 ? prefix + '/' + path.replace(/\d+$/, String(Number(normal[4]) + 1)) : null };
    }
    if (/^pulls\/[1-9]\d*\/checks$/.test(path)) {
      const pull = yield* this.api(token, base + 'pulls/' + ref.number);
      const checks = access.checks === 'unavailable' ? null :
        yield* this.api(token, base + 'commits/' + encodeURIComponent(pull.head.sha) + '/check-runs', { response: 'checks' });
      return checks === null ? { status: 'unavailable', reason: 'The GitHub token cannot read CI checks for this repository' } : { status: 'ok', checks };
    }
    const thread = /^pulls\/[1-9]\d*\/thread\/([1-9]\d*)(?:\?offset=(\d+))?$/.exec(path);
    if (!thread) throw Error();
    const rows = yield* this.pages(token, base + 'pulls/' + ref.number + '/comments');
    const selected = rows.find(row => String(row.id) === thread[1]);
    const root = selected.in_reply_to_id || selected.id;
    const messages = rows.filter(row => row.id === root || row.in_reply_to_id === root)
      .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
    const offset = Number(thread[2] || 0);
    return { status: 'ok', messages: messages.slice(offset, offset + 20), next_resource: offset + 20 < messages.length
      ? prefix + '/pulls/' + ref.number + '/thread/' + thread[1] + '?offset=' + (offset + 20) : null };
  }
})
