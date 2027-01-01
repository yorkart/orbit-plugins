# Orbit plugins

This repository maintains the Orbit Plugin API v2 implementations.
The registry publishes six independent packages from `plugins/`, including
the Feishu application, personal WeChat, Feishu Bot, WeCom Bot, GitHub and GitLab.
The SDK performs network and command I/O in a worker per connection.
Orbit authorizes calls, selects credentials and owns durable consumer offsets.

## Use

Open **Settings → Plugins**. Refresh the official source, import selected .orbit archives with their matching registry.json or register an enterprise HTTPS source. Review the origin, permissions and digest before installing a package. Refreshing a catalog leaves installed versions in place. Every external package is installed explicitly. After a refresh, choose
**Update** to switch an installed version. Install, update and uninstall take
effect immediately. Remove account references and connections before uninstall.
The publisher and compatibility contract remain bound to the ID.
 Create global accounts in **Settings → Plugins**. Choose a connection, repository scope and admission policy in each namespace under **Assistant → Subscriptions**. The GitHub plugin handles issues, PRs, checks and review replies. The GitLab plugin handles MRs, threaded discussions and replies. Both support source reads, ownership checks and follow-up on bound reviews.

For message delivery, create or reuse connections in **Settings → Notifications** and select them for task completion or automation failure notifications.

## IM operations

The package tests validate every declared operation and authentication
handler against the SDK map. Both programs implement the SDK's authentication contract.
Feishu verifies the application secret and checks the bot identity. WeChat verifies the account and scanner during restoration.
An opaque continuation carries pending scan state. Only the prompt reaches
the plugin settings frame. All IM packages use the same settings bridge.

| Program | Notifications | Subscriptions | Other operations |
| --- | --- | --- | --- |
| Feishu application | Yes | Yes | Replies, reactions, history, context, image downloads, chats and members |
| Personal WeChat | Yes | No | QR pairing and refresh of the scanner's private delivery context |
| Feishu Bot and WeCom Bot packages | Yes | No | Webhook delivery |

The Feishu program converts live events and history into the same `ImMessage`
and normalizes context rows, image references and delivery receipts before
they cross the worker boundary. It omits the bot's own messages from
history while retaining explicit deletions and per-item failures. Replies,
reactions and downloads receive the original chat ID. A failed reaction cannot substitute for a
text reply. WeChat's `refresh` handles session refresh and never publishes
assistant events.

## Adding an IM plugin

For an ordinary platform, ship a registry package with its settings page,
origin, capability list and handlers. The page calls `orbit.saveConfig` and
responds to prompts via `orbit.continueAuth` or `orbit.cancelAuth`. The
`authenticate` handler may return a prompt with private continuation state.
A verified result supplies the stable account and optionally an opaque
credential. The independent `identity` check must agree before publication.

Declare `session.refresh` for background maintenance. Implement one bounded
`refresh` call and a read-only `session` query. Keep tokens in `this.secrets`
and cursors in `this.storage`. Only `message.listen` produces subscription events.
Check a notification with `orbit.testDelivery()` and record a user response
using `orbit.receipt(testId, received)`.

## Official IM packages and SDK upgrades

Install `orbit-feishu` or `orbit-wechat` from the official HTTPS source.
Review the package digest and requested resources. Private registries and local
archives cannot request these privileges. Previous built-in IM bindings are
discarded. Create new connections and explicitly select each destination
and subscription. Webhook packages remain separate choices.

Feishu 4 bundles `@larksuiteoapi/node-sdk` at build time. The custom app
uses App ID and App Secret for bot authentication. Personal logins, platform
executables and macOS Keychain access are unnecessary. Enable long connections
and subscribe to `im.message.receive_v1`, publish the app and grant the
required chat, message and member scopes.

`Client` uses the worker's HTTPS transport on `open.feishu.cn`. The SDK
cache adapter stores expiring tenant tokens in memory per connection and
credential. Identity checks always use fresh credentials. `WSClient` and
`EventDispatcher` use a binary socket shim restricted to approved Feishu
subdomains. If a ping receives no inbound frame for ten seconds, the listener
exits so Connector can reconnect with backoff. The adapter evicts only the
rejected token and retries a read once, including an attachment GET with
a JSON error. It never automatically repeats a send, reply or reaction.

Feishu uses the SDK message validator for both live and historical events.
Text remains intact when an apparent image reference exceeds the ID or
attachment count limit. Only standard IM operations are exposed. The
plugin awaits the worker's journaled emit before acknowledging a live
message. Each subscriber maintains its own progress.

Upgrade Server to the bundled runtime first. Review `wss://*.feishu.cn` on
the new archive. Upgrading the independently installed Feishu 3 plugin
preserves verified connections, settings and subscriptions. Re-enter missing
or invalid credentials for the same bot. Update the pinned SDK dependency,
lockfile, third-party notices and plugin version together. Run the packaged
transport tests on every SDK update.

The WeChat package only requests HTTPS subdomains and additional headers.

## Build

Use Node 24. Install the SDK archive built with `npm pack` in the SDK repository.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm install --no-save --ignore-scripts /path/to/yorkart-orbit-sdk-2.0.0.tgz
npm run validate
npm run build
npm test
```

Tests use local fixtures. Verify live permissions, rate limits and delivery before
enabling production subscriptions. Every platform ships as its own archive.
A release contains the catalog, archives, third-party notices and checksums. No files need
to be copied into Server. For a change, increment the affected package version.
Keep its capabilities, origin, Git review URL and authentication contract compatible.
Use a new ID for a breaking change.

The server invokes each handler with JSON. The local SDK provides `this.http`,
`this.exec`, `this.storage` and `this.secrets`. The worker emits ordered events
and a terminal result or error. It never requests an operation from the server.

- GitHub and GitLab implement `GitHandlers`. Use `this.publish` to send a batch
  with an optional opaque checkpoint. The server validates scope and commits
  progress per consumer. Retried batches can contain known native IDs.
- The Feishu worker owns authentication, token renewal, response decoding,
  paged discovery, history, live events, attachments, cards and replies. It
  emits readiness and normalized IM messages through `this.emit`.
- The WeChat worker handles QR login, authenticated requests, direct scanner
  context and stale-session detection. It updates its private context atomically
  before retrying a stale send with the same delivery ID.

## Release

The `plugins/` directory holds the sources. Each plugin has a `plugin.json` and its own
version. The build writes the following generated files under the ignored `dist/` directory.

- `registry.json` lists metadata and a download URL, byte count and SHA-256 per plugin.
- `<id>-<version>.orbit` contains the packaged manifest, backend and optional UI or skill.
- `THIRD_PARTY_NOTICES.txt` credits the artwork shipped in the packages.
- `checksums.txt` covers all archives, the index and the notices.

Each official `plugin.json` declares a vector `icon`, an English `description` and
a Simplified Chinese entry in `descriptionI18n`. The SDK copies this metadata into
the archive and builds the index from the archive. The catalog needs no image host.
Bump the package version when editing these fields. Deploy a Server that accepts the
new metadata before promoting the index to `latest`. Older strict registry readers
reject unknown fields.

Local builds use relative URLs. Serve the files side by side or select the desired archives
with the index for offline import. For a versioned build set `ORBIT_RELEASE` and
`ORBIT_BASE_URL` before running build and test.

The build workflow packs the SDK from a pinned commit of `yorkart/orbit-sdk`.
Update the pin when changing the SDK contract.
Pull requests and pushes to `main` validate, test and upload the `orbit-plugins`
workflow artifact with read-only permissions. They leave the official registry unchanged.
Manual runs also build only by default.

Once the Server supports the v2 registry, open **Actions → Plugin release → Run workflow**,
select `main` and enable `publish_latest`. The publish job checks the build's checksums
and skips publication if `main` has advanced. It creates one GitHub Release and updates
`latest`. Each index points to that tag's packages. The stable index URL is
`https://github.com/yorkart/orbit-plugins/releases/latest/download/registry.json`.

## Private Git platforms

Place the plugins you intend to distribute in your own project. For a compatible internal GitLab instance, copy the gitlab plugin directory into plugins/, assign a unique permanent ID, change the display name and HTTPS origin, update SKILL.md and rebuild. The default web origin matches the API origin. For GitHub-compatible services with a separate API host, set git.webOrigin as well. Adapt endpoint paths if the internal service uses an API prefix. The SDK provides both the ID and web origin to handlers as this.platform.

Host the generated registry.json or provide your own index following the SDK schema. You can store archives separately and use any publishing pipeline. Keep all credentials in Orbit, outside the package. Use distinct IDs for forks to avoid conflicts with existing publisher bindings. Credentials belong to the global connection UUID. Namespaces retain independent subscription scopes and progress.

## Git workbench

GitHub and GitLab 2.1.0 declare `git.read` for authored review lists, detail, revision-pinned file diffs, commit links and repository avatars. Install the desired package and verify a Connector with repository read permissions. The workbench passes a canonical repository name, never a local checkout path. Tokens stay in the per-connection worker call. API headers, page cursors, missing discussions, checks and link formats are interpreted here. File requests must match the review's changed files. GitHub REST discussions with unavailable resolution state are marked unknown. GitLab uses the MR comparison refs and source project for fork changes.
