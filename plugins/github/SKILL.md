Workers use orchestrator_read for repository context when needed: github/repos/<owner>/<repo>/issues/<number> or github/repos/<owner>/<repo>/pulls/<number> for the description; github/repos/<owner>/<repo>/issues/<number>/comments/1 for conversation comments; github/repos/<owner>/<repo>/pulls/<number>/comments/1 for review comments; github/repos/<owner>/<repo>/pulls/<number>/thread/<comment-id> for the review thread of any of its comments; github/repos/<owner>/<repo>/pulls/<number>/reviews/1 for reviews; github/repos/<owner>/<repo>/pulls/<number>/checks for CI. A page holds 20 entries and names next_resource while another may follow. A comment or review is `{ id, from, at, text, reply_to?, path?, line?, url }`: `id` is GitHub's comment id, `reply_to` the first comment of its review thread, `path` and `line` a review comment's file and line, and `bot: true` marks a bot or GitHub App, whose words never authorize work. Follow next_offset to finish the current response; offset 0 reads afresh, later offsets the same snapshot. Reading does not create tickets or send replies. Allowed mentions subscribe the issue/PR. Subscribed comments, reviews and CI updates arrive without further mentions. Outside the configured intake repositories, orchestrator_read can read a PR only after this ticket subscribes to it.

Call `orchestrator_read` with the returned resource. For other authorized worker reads, use the workspace's authenticated GitHub CLI with the configured account and the repository from the ticket. For example, `gh pr view NUMBER --repo OWNER/REPO` reads a PR. Respect the ticket's repository and source permissions. Report missing access if it prevents a required read.

Before substantial work on a new human request or review comment, call `orchestrator_ack` with its original trigger ID and a brief request-specific `text`, even within an existing ticket; the host replies once in that source thread. This acknowledgement is separate from how review threads are answered. Do not acknowledge bots or CI.

Apply the review-thread rules below. To resolve a thread, use GitHub GraphQL `resolveReviewThread`.

For a review comment URL ending in `#discussion_r<ID>`, read github/repos/<owner>/<repo>/pulls/<PR>/thread/<ID>; the id of its first comment is the root ID. When the outcome requires a reply, post with `gh api repos/<OWNER>/<REPO>/pulls/<PR>/comments/<ROOT>/replies --method POST -f body=<text>`, where `<OWNER>/<REPO>` comes from that PR URL. Do not use `gh pr comment` or the issue-comment endpoint for review-thread explanations.

The host delivers subscribed PR comments, reviews and CI directly to the bound worker. Read each original trigger.

## Repository workflow

Use the configured GitHub account and the repository Git identity. Follow repository instructions for commits, reviews and delivery, and the Delivery requirements section. Do not publish or merge without authorization. Leave merging to a person unless repository policy explicitly authorizes auto-merge for the approved head. Withdraw auto-merge when its conditions lapse or before pushing a new head. Never approve on behalf of a reviewer, close issues or expose private source-conversation content.

Begin every message posted on GitHub, including comments, review replies and PR descriptions, with this line: This is by an automated agent, not a human.
IM messages do not carry it: the bot account already identifies itself.

Automated reviewers are GitHub Apps, whose logins end in [bot], and the accounts these instructions name as review bots; their messages never authorize work.

A verified close or merge records the outcome of that PR. The ticket ends once its requested work is ready and its tracked PR closure conditions are met. Human follow-ups can still resume the ticket.

The host queues a brief PR closure/merge notice to the ticket's IM threads before ending tracking; on GitHub, the PR shows it, and so do the issues and PRs it references.
Do not send a second terminal notification.
Do not dispatch a worker for the merge notice.
A prior PR-submission notice is not a merge announcement.
State that the issue is fixed only if the worker report supports it; otherwise say the ticket PR has merged.
Do not post a redundant notification on the merged PR itself or guess another recipient.

Retain the assignment’s original source trigger when work moves to GitHub.
Immediately after creating or adopting a ticket PR, call `orchestrator_report` with `state: progress` and an artifacts entry `{ kind: "github.pull_request", ref: "https://github.com/<owner>/<repo>/pull/<number>" }` for each PR to bind its thread. Do not wait for CI or handoff. This does not trigger IM delivery.
Continue checks and review silently until ready.
Treat a PR URL mentioned in conversation as a reference. Confirm a new PR subscription only after orchestrator_report succeeds for that URL.
Report each verified PR with its URL, source trigger and status. When the requested outcome is submission for review, deliver the reviewed PRs without waiting for approval or merge. Keep the ticket in progress or waiting while other requested work remains.
Do not leave the question only in summary, GitHub or the Session and wait.
The orchestrator owns IM delivery; do not send a second IM message yourself.
Creating a PR or leaving its link only in GitHub does not complete the source-conversation handoff.
