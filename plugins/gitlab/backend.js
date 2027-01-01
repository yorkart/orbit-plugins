import { connector, paused } from '../../shared/connector.js';
const methods = (() => {
const encodedPath = value => value.split('/').map(encodeURIComponent).join('/');
const user = value => ({ id: String(value?.id ?? ''), username: value?.username ?? '', display_name: value?.name || value?.username || '' });
const summary = mr => ({ number: mr.iid, status: mr.state === 'opened' ? 'open' : mr.state,
  draft: mr.draft ?? mr.work_in_progress ?? /^(Draft|WIP):/i.test(mr.title), title: mr.title,
  source_branch: mr.source_branch, target_branch: mr.target_branch, url: mr.web_url,
  created_at: mr.created_at, updated_at: mr.updated_at });
const comment = note => ({ id: String(note.id), author: note.author?.username ?? '', body: note.body ?? '',
  created_at: note.created_at ?? '', updated_at: note.updated_at ?? '' });

return ({
  async commitLinks({ repository, commit }) {
    const remote_url = this.platform.webOrigin + '/' + encodedPath(repository);
    return { remote_url, commit_url: remote_url + '/-/commit/' + encodeURIComponent(commit) };
  },
  async listPullRequests({ token, identity, repository, state }) {
    if (!['open', 'all'].includes(state)) throw Error('Invalid state');
    const current = await this.api(token, 'user');
    if (!identity.id || String(current.id) !== identity.id) throw Error('Account changed');
    const items = await this.pages(token, this.project(repository) + '?scope=all&author_id=' + encodeURIComponent(current.id)
      + '&order_by=updated_at&sort=desc' + (state === 'open' ? '&state=opened' : ''));
    return { current_user: user(current), pull_requests: items.filter(item => item.author?.id === current.id).map(summary) };
  },
  decodeHttp({ status, method, response, headers, message }) {
    const forbidden = status === 403 && headers['retry-after'] == null && headers['x-ratelimit-remaining'] !== '0' && !/rate limit/i.test(message);
    if (response === 'optional' && (forbidden || [404, 410].includes(status))) return { optional: true };
    if (response === 'page') return { next: headers['x-next-page'] ?? null };
    return { forbidden, gone: status === 410 || status === 403 && /locked/i.test(message) || method === 'POST' && status === 404 };
  },
  async repositoryInfo({ token, repository }) {
    const project = await this.api(token, 'projects/' + encodeURIComponent(repository));
    const avatar = project.namespace?.avatar_url;
    return { avatar_url: avatar?.startsWith('/') ? this.platform.webOrigin + avatar : avatar || null };
  },
  async pages(token, path) {
    const results = [];
    await this.eachPage(token, path, ({ rows }) => { results.push(...rows); });
    return results;
  },
  async threads(token, endpoint) {
    const discussions = await this.pages(token, endpoint + '/discussions');
    return discussions.flatMap(discussion => {
      const notes = (discussion.notes ?? []).filter(note => !note.system);
      if (!notes.length) return [];
      const first = notes[0];
      const position = first.position;
      const resolvable = notes.filter(note => note.resolvable);
      const status = resolvable.length ? resolvable.every(note => note.resolved) ? 'resolved' : 'open' : 'comment';
      const comments = notes.map(comment);
      return [{ id: String(discussion.id), path: position?.new_path ?? position?.old_path ?? null,
        line: position?.new_line ?? position?.old_line ?? null, status, author: comments[0].author, body: comments[0].body,
        updated_at: comments.at(-1).updated_at, comments }];
    });
  },
  async pullRequest({ token, repository, number }) {
    const endpoint = this.path({ repository, number });
    const mr = await this.api(token, endpoint);
    const warnings = [];
    const files = await this.pages(token, endpoint + '/diffs');
    const threads = await this.threads(token, endpoint);
    const commits = await this.pages(token, endpoint + '/commits');
    const approvals = await this.api(token, endpoint + '/approvals', { response: 'optional' });
    if (!approvals) warnings.push('Approval status unavailable');
    const pipeline = mr.head_pipeline ?? (await this.pages(token, endpoint + '/pipelines')).find(value => value.sha === mr.sha);
    const jobs = pipeline ? await this.pages(token, 'projects/' + encodeURIComponent(pipeline.project_id ?? mr.source_project_id ?? repository)
      + '/pipelines/' + encodeURIComponent(pipeline.id) + '/jobs') : [];
    const checks = jobs.map(job => ({ id: String(job.id), name: job.name ?? '', status: job.status ?? 'unknown',
      conclusion: ['success', 'failed', 'canceled', 'skipped'].includes(job.status) ? job.status : '',
      details_url: job.web_url ?? null, description: job.failure_reason ?? '', text: '', required: !job.allow_failure,
      started_at: job.started_at ?? null, completed_at: job.finished_at ?? null }));
    const pipelineStatus = pipeline?.status;
    const ci = pipelineStatus === 'success' ? 'passed' : ['failed', 'canceled'].includes(pipelineStatus) ? 'failed'
      : ['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'manual', 'scheduled'].includes(pipelineStatus) ? 'pending' : 'unknown';
    const mergeState = mr.detailed_merge_status ?? mr.merge_status ?? 'unknown';
    const unknown = ['unknown', 'unchecked', 'checking', 'preparing', 'approvals_syncing'].includes(mergeState);
    const draft = summary(mr).draft;
    const mergeable = unknown ? null : ['mergeable', 'can_be_merged'].includes(mergeState) && !draft;
    const count = Number.parseInt(mr.changes_count, 10);
    if ((Number.isFinite(count) && files.length < count) || String(mr.changes_count).endsWith('+')) warnings.push(`File list may be incomplete: ${files.length}/${mr.changes_count}.`);
    if (files.some(file => file.too_large || file.collapsed)) warnings.push('Some file patches are collapsed or too large in GitLab.');
    return { ...summary(mr), description: mr.description ?? '', changes_count: Number.isFinite(count) ? count : files.length,
      commits_count: commits?.length ?? 0, review_status: approvals ? approvals.approved === true || approvals.approvals_left === 0 ? 'approved' : 'review_required' : 'unknown',
      check_summary_status: ci, mergeable, reviewers: (mr.reviewers ?? []).map(user), checks,
      unresolved_threads: threads.filter(value => value.status === 'open'), files: files.map(file => {
        const complete = typeof file.diff === 'string' && !file.too_large && !file.collapsed;
        const lines = complete ? file.diff.split('\n') : [];
        return { path: file.new_path, change_type: file.new_file ? 'A' : file.deleted_file ? 'D' : file.renamed_file ? 'R' : 'M',
          additions: complete ? lines.filter(line => line.startsWith('+') && !line.startsWith('+++')).length : null,
          deletions: complete ? lines.filter(line => line.startsWith('-') && !line.startsWith('---')).length : null };
      }), author: mr.author ? user(mr.author) : null, labels: mr.labels ?? [], milestone: mr.milestone?.title ?? null,
      diverged_commits_count: mr.diverged_commits_count ?? 0, merge_checks: [{ name: 'merge_state', passed: mergeable, reason: mergeState }],
      threads, warnings };
  },
  async content(token, repository, path, ref) {
    if (!repository || !ref || path.split('/').some(part => !part || part === '.' || part === '..')) throw Error('Invalid file');
    const value = await this.api(token, 'projects/' + encodeURIComponent(repository) + '/repository/files/' + encodeURIComponent(path) + '?ref=' + encodeURIComponent(ref));
    if (value.encoding !== 'base64' || value.size > 1024 * 1024) return { text: null, binary: false, truncated: true };
    return this.decodeFile(value.content);
  },
  async pullRequestDiff({ token, repository, number, path, patch_only }) {
    const endpoint = this.path({ repository, number });
    const files = await this.pages(token, endpoint + '/diffs');
    const file = files.find(value => value.new_path === path);
    if (!file) throw Error('File is not part of this review');
    const request = await this.api(token, endpoint);
    const oldPath = file.old_path ?? path;
    let original = { text: '', binary: false, truncated: false };
    let modified = { ...original };
    if (!file.new_file) original = await this.content(token, repository, oldPath, request.diff_refs?.base_sha);
    if (!file.deleted_file) modified = await this.content(token, request.source_project_id ?? repository, path, request.diff_refs?.head_sha ?? request.sha);
    const hunks = file.collapsed || file.too_large ? null : file.diff;
    const binary = original.binary || modified.binary;
    const truncated = original.truncated || modified.truncated || !binary && !hunks && original.text !== modified.text;
    const patch = binary || truncated ? null : hunks ? '--- a/' + oldPath + '\n+++ b/' + path + '\n' + hunks : '';
    return { number, path, original_path: oldPath === path ? null : oldPath,
      original: patch_only ? null : original.text, modified: patch_only ? null : modified.text, patch, binary, truncated };
  },
  async api(token, path, options = {}) {
    return await this.http({ path: '/api/v4/' + path, headers: { 'private-token': token }, ...options });
  },
  project(repository) { return 'projects/' + encodeURIComponent(repository) + '/merge_requests'; },
  path(ref) { return this.project(ref.repository) + '/' + ref.number; },
  userId(user, identity) {
    return String(user?.id ?? '');
  },
  async identity({ token }) {
    const user = await this.api(token, 'user');
    return { id: String(user.id ?? ''), login: user.username };
  },
  async verify({ token, repository }) {
    const rows = await this.api(token, this.project(repository) + '?scope=all&per_page=1');
    return Array.isArray(rows);
  },
  async eachPage(token, path, consume, start = '1') {
    const seen = new Set();
    for (let page = Number(start); ; page++) {
      if (!Number.isSafeInteger(page) || page < 1) throw Error('Invalid page');
      const query = (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page;
      const { data: rows, next } = await this.api(token, path + query, { response: 'page' });
      if (!Array.isArray(rows) || rows.length && seen.has((rows[0].id ?? rows[0].new_path ?? rows[0].iid))) throw Error('Invalid page');
      if (rows.length) seen.add((rows[0].id ?? rows[0].new_path ?? rows[0].iid));
      const more = next ?? (rows.length === 100 ? String(page + 1) : '');
      if (more && (!rows.length || more !== String(page + 1))) throw Error('Invalid pagination');
      const proceed = await consume.call(this, { rows, more, page });
      if (proceed === false || !more) return;
    }
  },
  async details({ token, ref }) {
    const mr = await this.api(token, this.path(ref));
    if (mr.web_url?.toLowerCase().split(/[?#]/)[0].replace(/\/$/, '') !== ref.url) throw Error('Different MR');
    return mr;
  },
  async facts(input) {
    const mr = await this.details(input);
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
  async discussions(input, ref, checkpoint) {
    await this.eachPage(input.token, this.path(ref) + '/discussions', async function ({ rows, more }) {
      const events = [];
      for (const discussion of rows) {
        if (!Array.isArray(discussion.notes) || !discussion.id) throw Error('Invalid discussion');
        for (const note of discussion.notes) {
          const event = this.event(input, ref, note, discussion);
          if (event) events.push(event);
        }
      }
      await this.publish(checkpoint ? { publish: events, checkpoint: checkpoint(more) } : { publish: events, next: more });
    }, input.continuation);
  },
  async pollIntake(input) {
    const { repository, tracked, since, until, continuation } = input;
    const path = this.project(repository) + '?scope=all&state=all&order_by=created_at&sort=asc&updated_after=' + encodeURIComponent(since)
      + (until ? '&updated_before=' + encodeURIComponent(until) : '');
    const resume = continuation && JSON.parse(continuation);
    let failure;
    await this.eachPage(input.token, path, async function ({ rows, page }) {
      let start = 0;
      if (resume && page === resume.page) {
        start = rows.findIndex(row => row.iid === resume.iid);
        if (start < 0) {
          // A moved/deleted MR shifted the page boundary. Replay the bounded
          // window and let Orbit deduplicate previously published events.
          await this.pollIntake({ ...input, continuation: undefined });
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
          await this.publish({ publish: event ? [event] : [], checkpoint: checkpoint('') });
        } else {
          if (event) await this.publish({ publish: [event] });
          try { await this.discussions({ ...input, continuation: discussion }, ref, checkpoint); }
          catch (error) { if (error === paused) throw error; failure ??= error; }
        }
      }
    }, resume?.page);
    if (failure) throw failure;
    return [];
  },
  async pollPull(input) {
    const { ref, trackState } = input;
    // Report a merge even if another page must be retried using the previous cursor.
    try { await this.discussions(input, ref); }
    finally {
      if (trackState) {
        const mr = await this.details(input);
        if (mr.state === 'closed' || mr.state === 'merged') {
          const at = mr.state === 'merged' ? mr.merged_at : mr.closed_at;
          await this.publish({ publish: [{ number: ref.number, kind: 'close', nativeId: at, outcome: mr.state, actor: this.platform.id,
            human: false, at, text: ref.url + ' ' + mr.state }] });
        }
      }
    }
    return [];
  },
  async prepareReply({ token, ref, identity, marker, address }) {
    const path = this.path(ref);
    let found = false, sent = false;
    await this.eachPage(token, path + '/discussions', function ({ rows }) {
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
  async reply({ token, text, marker, plan }) {
    await this.api(token, plan.path, { method: 'POST', body: { body: text + '\n\n' + marker } });
    return true;
  },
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
  async read(input) {
    const { token, ref, resource } = input, page = /\/notes\/(\d+)$/.exec(resource)?.[1];
    if (!page) {
      const mr = await this.details(input);
      return { status: 'ok', message: { id: 'mr:' + ref.number, from: mr.author?.username, at: mr.created_at,
        text: [mr.title, mr.description].join('\n'), url: ref.url, state: mr.state } };
    }
    const rows = await this.api(token, this.path(ref) + '/notes?sort=asc&order_by=created_at&per_page=20&page=' + page);
    return { status: 'ok', messages: rows.filter(note => !note.system).map(note => ({
      id: note.id, from: note.author?.username, at: note.created_at, text: note.body, bot: note.author?.bot === true,
      url: ref.url + '#note_' + note.id })),
      next_resource: rows.length === 20 ? resource.replace(/\d+$/, String(Number(page) + 1)) : null };
  }
});
})()

export default connector(methods);
