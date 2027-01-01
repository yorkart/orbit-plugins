import { connector } from '../../shared/connector.js';
const methods = (() => {
const encodedPath = value => value.split('/').map(encodeURIComponent).join('/');
const user = value => ({ id: String(value?.id ?? ''), username: value?.login ?? '', display_name: value?.name || value?.login || '' });
const summary = pr => ({ number: pr.number, status: pr.merged_at ? 'merged' : pr.state, draft: pr.draft ?? false,
  title: pr.title, source_branch: pr.head.ref, target_branch: pr.base.ref, url: pr.html_url,
  created_at: pr.created_at, updated_at: pr.updated_at });
const comment = value => ({ id: String(value.id), author: (value.author ?? value.user)?.login ?? '', body: value.body ?? '',
  created_at: value.createdAt ?? value.created_at ?? '', updated_at: value.updatedAt ?? value.updated_at ?? '' });
const thread = (id, comments, path = null, line = null, status = 'comment') => ({ id: String(id), path, line, status,
  author: comments[0]?.author ?? '', body: comments[0]?.body ?? '', updated_at: comments.at(-1)?.updated_at ?? null, comments });

return ({
  async commitLinks({ repository, commit }) {
    const remote_url = this.platform.webOrigin + '/' + encodedPath(repository);
    return { remote_url, commit_url: remote_url + '/commit/' + encodeURIComponent(commit) };
  },
  async listPullRequests({ token, identity, repository, state }) {
    if (!['open', 'all'].includes(state)) throw Error('Invalid state');
    const current = await this.api(token, 'user');
    if (!identity.id || String(current.id) !== identity.id) throw Error('Account changed');
    const items = await this.pages(token, 'repos/' + repository + '/pulls?state=' + state + '&sort=updated&direction=desc');
    return { current_user: user(current), pull_requests: items.filter(item => item.user?.id === current.id).map(summary) };
  },
  decodeHttp({ status, headers, message, response, verifying }) {
    const permissions = headers['x-accepted-github-permissions'];
    const limited = headers['retry-after'] != null || headers['x-ratelimit-remaining'] === '0' || /rate limit/i.test(message);
    const forbidden = status === 403 && !limited && !!(permissions || /resource not accessible/i.test(message));
    if (response === 'optional' && [404, 410].includes(status)) return { optional: true };
    if (response === 'checks') {
      if (forbidden) return { checks: 'unavailable', optional: true };
      if (verifying && [404, 409].includes(status)) return { missing: true };
      if (status >= 200 && status < 300) return { checks: 'verified' };
    }
    return { permissions, forbidden, gone: status === 410 || status === 403 && /locked/i.test(message) };
  },
  async repositoryInfo({ token, repository }) {
    const repo = await this.api(token, 'repos/' + repository);
    return { avatar_url: repo.owner?.avatar_url || null };
  },
  async pullRequest({ token, repository, number }) {
    const prefix = 'repos/' + repository;
    const endpoint = prefix + '/pulls/' + number;
    const pr = await this.api(token, endpoint);
    const warnings = [];
    const files = await this.pages(token, endpoint + '/files');
    if (files.length < pr.changed_files) warnings.push('File list incomplete');
    const reviews = await this.pages(token, endpoint + '/reviews');
    const latest = new Map();
    for (const review of reviews) {
      if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) latest.set(review.user?.id, review.state);
    }
    const decisions = [...latest.values()];
    const review = decisions.includes('CHANGES_REQUESTED') ? 'changes_requested'
      : pr.requested_reviewers?.length ? 'review_required' : decisions.includes('APPROVED') ? 'approved' : 'unknown';
    const runs = await this.pages(token, prefix + '/commits/' + encodeURIComponent(pr.head.sha) + '/check-runs', true);
    const checks = runs.map(run => ({ id: String(run.id), name: run.name, status: run.status, conclusion: run.conclusion || '',
      details_url: run.details_url ?? null, description: run.output?.title ?? '', text: '', required: false,
      started_at: run.started_at ?? null, completed_at: run.completed_at ?? null }));
    const statuses = checks.map(check => check.conclusion || check.status);
    const ci = statuses.some(status => ['failure', 'error', 'cancelled', 'timed_out', 'action_required', 'startup_failure'].includes(status)) ? 'failed'
      : statuses.length && statuses.every(status => ['success', 'neutral', 'skipped'].includes(status)) ? 'passed' : statuses.length ? 'pending' : 'unknown';
    const comments = await this.pages(token, endpoint + '/comments');
    const groups = new Map();
    for (const item of comments) {
      const id = item.in_reply_to_id ?? item.id;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(item);
    }
    const threads = [...groups].map(([id, items]) => thread(id, items.map(comment), items[0].path, items[0].line, 'unknown'));
    if (threads.length) warnings.push('GitHub REST does not expose thread resolution status.');
    const general = await this.pages(token, prefix + '/issues/' + number + '/comments');
    threads.push(...general.map(value => thread('issue-' + value.id, [comment(value)])));
    const mergeState = (pr.mergeable_state || 'unknown').toUpperCase();
    const mergeable = mergeState === 'UNKNOWN' ? null : mergeState === 'CLEAN' && !pr.draft;
    return { ...summary(pr), description: pr.body ?? '', changes_count: pr.changed_files, commits_count: pr.commits,
      review_status: review, check_summary_status: ci, mergeable,
      reviewers: (pr.requested_reviewers ?? []).map(user), checks, unresolved_threads: threads.filter(value => value.status === 'open'),
      files: files.map(file => ({ path: file.filename, change_type: ({ added: 'A', removed: 'D', renamed: 'R', copied: 'C' })[file.status] ?? 'M',
        additions: file.additions ?? null, deletions: file.deletions ?? null })), author: user(pr.user), labels: (pr.labels ?? []).map(label => label.name),
      merge_checks: [{ name: 'merge_state', passed: mergeable, reason: mergeState }], threads, warnings, diverged_commits_count: 0,
      milestone: pr.milestone?.title ?? null };
  },
  async content(token, repository, path, ref) {
    if (!repository || !ref || path.split('/').some(part => !part || part === '.' || part === '..')) throw Error('Invalid file');
    const value = await this.api(token, 'repos/' + encodedPath(repository) + '/contents/' + encodedPath(path) + '?ref=' + encodeURIComponent(ref));
    if (value.encoding !== 'base64' || value.size > 1024 * 1024) return { text: null, binary: false, truncated: true };
    return this.decodeFile(value.content);
  },
  async pullRequestDiff({ token, repository, number, path, patch_only }) {
    const endpoint = 'repos/' + repository + '/pulls/' + number;
    const files = await this.pages(token, endpoint + '/files');
    const file = files.find(value => value.filename === path);
    if (!file) throw Error('File is not part of this review');
    const request = await this.api(token, endpoint);
    const oldPath = file.previous_filename ?? path;
    let original = { text: '', binary: false, truncated: false };
    let modified = { ...original };
    if (file.status !== 'added') {
      const comparison = await this.api(token, 'repos/' + repository + '/compare/' + encodeURIComponent(request.base.sha)
        + '...' + encodeURIComponent(request.head.sha) + '?per_page=1');
      original = await this.content(token, repository, oldPath, comparison.merge_base_commit.sha);
    }
    if (file.status !== 'removed') modified = await this.content(token, repository, path, request.head.sha);
    const hunks = file.patch;
    const binary = original.binary || modified.binary;
    const truncated = original.truncated || modified.truncated || !binary && !hunks && original.text !== modified.text;
    const patch = binary || truncated ? null : hunks ? '--- a/' + oldPath + '\n+++ b/' + path + '\n' + hunks : '';
    return { number, path, original_path: oldPath === path ? null : oldPath,
      original: patch_only ? null : original.text, modified: patch_only ? null : modified.text, patch, binary, truncated };
  },
  async api(token, path, options = {}) {
    return await this.http({ path: '/' + path, headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28' }, ...options });
  },
  userId(user) {
    return Number.isSafeInteger(user?.id) && user.id > 0 ? String(user.id) : '';
  },
  async identity({ token }) {
    const user = await this.api(token, 'user');
    return { id: this.userId(user), login: user?.login };
  },
  async verify({ token, repository, continuation }) {
    const root = 'repos/' + repository;
    if (!continuation) {
      const repo = await this.api(token, root, { probe: 'repository' });
      if (!repo || !('default_branch' in repo)) return false;
      return { continuation: { default_branch: repo.default_branch, size: repo.size } };
    }
    const repo = continuation;
    for (const [path, probe] of [['issues', 'Issues'], ['issues/comments', 'Issue comments'], ['pulls/comments', 'PR review comments']]) {
      const rows = await this.api(token, root + '/' + path + '?per_page=1', { probe });
      if (!Array.isArray(rows)) return false;
    }
    if (!repo.default_branch) return { intake: true, checks: 'no_branch' };
    const path = root + '/commits/' + encodeURIComponent(repo.default_branch) + '/check-runs?per_page=1';
    const checks = await this.api(token, path, { response: 'checks', probe: 'CI checks' });
    if (checks === null) return { intake: true, checks: 'unavailable' };
    if (repo.size === 0 && checks.missing) {
      const branches = await this.api(token, root + '/branches?per_page=1', { probe: 'branches' });
      if (Array.isArray(branches) && !branches.length) return { intake: true, checks: 'no_branch' };
    }
    return Array.isArray(checks.check_runs) && { intake: true, checks: 'verified' };
  },
  async pages(token, path, checks = false) {
    const rows = [];
    for (let page = 1; page <= 20; page++) {
      const data = await this.api(token, path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page,
        checks ? { response: 'checks' } : {});
      if (checks && data === null) return [];
      const items = checks ? data.check_runs : data;
      if (!Array.isArray(items)) throw Error('Expected a list');
      rows.push(...items);
      if (items.length < 100) return rows;
    }
    throw Error('Too many results');
  },
  async facts({ token, identity, ref }) {
    const pr = await this.api(token, 'repos/' + ref.repository + '/pulls/' + ref.number);
    return { url: pr.html_url, state: pr.state, authorId: this.userId(pr.user),
      branch: pr.head?.ref || '', headRepository: (pr.head?.repo?.full_name || '').toLowerCase() };
  },
  event({ repository, identity }, value, number, root, issue) {
    const login = value.user?.login;
    if (!login || this.userId(value.user) === identity.id) return;
    const text = (root ? (value.title || '') + '\n\n' : '') + (value.body || '');
    const kind = root ? 'root' : value.node_kind || (value.pull_request_url ? 'review-comment' : 'comment');
    const at = root ? value.created_at || value.updated_at : value.updated_at || value.created_at;
    const url = value.html_url || '';
    const comment = this.discussion(repository, number, url);
    return { number, issue, kind, nativeId: String(value.id ?? ''), ...(!root && { revision: at }),
      actor: login, human: value.user.type === 'User', at, text, url, meta: { root },
      mentioned: !!text.toLowerCase().match(/@[a-z\d][a-z\d_-]*/g)?.includes('@' + identity.login.toLowerCase()),
      address: { issue: String(number), repository, url, ...(comment && { discussion: String(value.in_reply_to_id || comment) }) } };
  },
  async pollIntake(input) {
    const { token, repository, since } = input;
    const base = 'repos/' + repository + '/', suffix = 'sort=updated&direction=asc&since=' + encodeURIComponent(since);
    const issues = await this.pages(token, base + 'issues?state=all&' + suffix);
    const comments = await this.pages(token, base + 'issues/comments?' + suffix);
    const reviews = await this.pages(token, base + 'pulls/comments?' + suffix);
    const pulls = new Map(issues.map(row => [Number(row.number), !!row.pull_request]));
    const events = issues.map(row => this.event(input, row, Number(row.number), true, !row.pull_request)).filter(Boolean);
    try {
      for (const row of [...comments, ...reviews]) {
        const number = Number((row.issue_url || row.pull_request_url || '').split('/').pop());
        if (!Number.isSafeInteger(number) || number <= 0) continue;
        if (!pulls.has(number)) pulls.set(number, !!row.pull_request_url || /\/pull\/[1-9]\d*/.test(row.html_url || '')
          || !!(await this.api(token, base + 'issues/' + number)).pull_request);
        const event = this.event(input, row, number, false, !pulls.get(number));
        if (event) events.push(event);
      }
    } finally {
      for (let i = 0; i < events.length; i += 100) await this.publish({ publish: events.slice(i, i + 100) });
    }
    return [];
  },
  async pollPull(input) {
    const { token, ref, since, until, intakeSince, trackState, access } = input;
    const { repository, number } = ref, base = 'repos/' + repository + '/';
    if (!intakeSince || Date.parse(intakeSince) > Date.parse(since)) {
      for (const kind of ['issues', 'pulls']) {
        const rows = await this.pages(token, base + kind + '/' + number + '/comments?since=' + encodeURIComponent(since));
        await this.publish({ publish: rows.map(row => this.event(input, row, number, false, false)).filter(Boolean) });
      }
    }
    const reviews = await this.pages(token, base + 'pulls/' + number + '/reviews');
    await this.publish({ publish: reviews.filter(row => typeof row.submitted_at === 'string').map(row => this.event(input,
      { ...row, updated_at: row.submitted_at, body: row.state + '\n' + (row.body || ''), node_kind: 'review' }, number, false, false)).filter(Boolean) });
    if (!trackState) return [];
    const pr = await this.api(token, base + 'pulls/' + number);
    const sha = pr.head.sha;
    const checks = access.checks === 'unavailable' ? [] :
      await this.pages(token, base + 'commits/' + encodeURIComponent(sha) + '/check-runs', true);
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
  async prepareReply({ token, identity, ref, marker, address }) {
    const { repository, number } = ref;
    const base = 'repos/' + repository + '/';
    let path = base + 'issues/' + number + '/comments', root;
    const discussion = this.discussion(repository, number, address.url);
    if (discussion) {
      const comment = await this.api(token, base + 'pulls/comments/' + discussion, { response: 'optional' });
      if (comment) { root = String(comment.in_reply_to_id || comment.id); path = base + 'pulls/' + number + '/comments'; }
    }
    const rows = await this.pages(token, path);
    if (rows.some(row => this.userId(row.user) === identity.id && (!root || String(row.in_reply_to_id) === root)
      && String(row.body).includes(marker))) return 'sent';
    return { path: root ? path + '/' + root + '/replies' : path, inline: !!root };
  },
  async reply({ token, text, marker, plan }) {
    await this.api(token, plan.path, { method: 'POST', body: { body: text + '\n\n' + marker } });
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
  async read({ token, resource, ref, access }) {
    const prefix = this.platform.id + '/repos/' + ref.repository, base = 'repos/' + ref.repository + '/';
    const path = resource.slice(prefix.length + 1);
    const normal = /^(issues|pulls)\/([1-9]\d*)(?:\/(comments|reviews)\/([1-9]\d*))?$/.exec(path);
    if (normal) {
      if (!normal[3]) return { status: 'ok', message: await this.api(token, base + path) };
      const rows = await this.api(token, base + normal[1] + '/' + normal[2] + '/' + normal[3] + '?per_page=20&page=' + normal[4]);
      return { status: 'ok', messages: rows.map(row => ({ id: row.id, from: row.user?.login, at: row.created_at ?? row.submitted_at,
        text: row.body, reply_to: row.in_reply_to_id, path: row.path, line: row.line, url: row.html_url, bot: row.user?.type !== 'User' })),
        next_resource: rows.length === 20 ? prefix + '/' + path.replace(/\d+$/, String(Number(normal[4]) + 1)) : null };
    }
    if (/^pulls\/[1-9]\d*\/checks$/.test(path)) {
      const pull = await this.api(token, base + 'pulls/' + ref.number);
      const checks = access.checks === 'unavailable' ? null :
        await this.api(token, base + 'commits/' + encodeURIComponent(pull.head.sha) + '/check-runs', { response: 'checks' });
      return checks === null ? { status: 'unavailable', reason: 'The GitHub token cannot read CI checks for this repository' } : { status: 'ok', checks };
    }
    const thread = /^pulls\/[1-9]\d*\/thread\/([1-9]\d*)(?:\?offset=(\d+))?$/.exec(path);
    if (!thread) throw Error();
    const rows = await this.pages(token, base + 'pulls/' + ref.number + '/comments');
    const selected = rows.find(row => String(row.id) === thread[1]);
    const root = selected.in_reply_to_id || selected.id;
    const messages = rows.filter(row => row.id === root || row.in_reply_to_id === root)
      .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
    const offset = Number(thread[2] || 0);
    return { status: 'ok', messages: messages.slice(offset, offset + 20), next_resource: offset + 20 < messages.length
      ? prefix + '/pulls/' + ref.number + '/thread/' + thread[1] + '?offset=' + (offset + 20) : null };
  }
});
})()

export default connector(methods);
