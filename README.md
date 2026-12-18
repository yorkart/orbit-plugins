# Orbit plugins

This repository publishes a v1 connector registry. Orbit Server preinstalls a pinned copy of the GitHub and GitLab packages so that existing subscriptions also work offline. Feishu Bot sends messages to a chat. WeCom Bot uses a group webhook. Personal WeChat and the Feishu listener retain their existing setup in Orbit.

## Use

Open **Settings → Plugins**. Refresh the official source, import selected .orbit archives with their matching registry.json or register an enterprise HTTPS source. Review the origin, permissions and digest before installing a package. Refreshing a catalog leaves installed versions in place. GitHub and GitLab updates use the official source. A local import skips identical preinstalled packages and rejects changes to their protected IDs.

Restart Server after changing installed Git plugins. Configure the account, repositories and admission policy in **Assistant → Connectors** for each namespace. The GitHub plugin handles issues, PRs, checks and review replies. The GitLab plugin handles MRs, threaded discussions and replies. Both support source reads, ownership checks and follow-up on bound reviews.

For message delivery, create destinations in **Settings → Connections** and select them for task completion or automation failure notifications.

## Build

Use Node 24. Install the SDK archive built with `npm pack` in the SDK repository.

```sh
npm install --no-save --ignore-scripts /path/to/yorkart-orbit-sdk-0.2.0.tgz
npm run validate
npm run build
npm test
```

The tests use local fixtures. Verify actual API permissions, rate limits and delivery before enabling production subscriptions. To update the release snapshot for Orbit Server, run `node scripts/git-snapshot.js > default-git.json` after a successful build. Copy that file into Server's `src/modules/plugins/` directory and run its Git connector tests. Only generated package data crosses the repository boundary.

## Release

The `plugins/` directory holds the sources. Each plugin has a `plugin.json` and its own
version. The build writes the following generated files under the ignored `dist/` directory.

- `registry.json` lists metadata and a download URL, byte count and SHA-256 per plugin.
- `<id>-<version>.orbit` contains the packaged manifest, backend and optional UI or skill.
- `checksums.txt` covers all archives and the index.

Local builds use relative URLs. Serve the files side by side or select the desired archives
with the index for offline import. For a versioned build set `ORBIT_RELEASE` and
`ORBIT_BASE_URL` before running build and test.

The GitHub Actions workflow requires the `v0.2.0` tag in `yorkart/orbit-sdk`.
It packs the SDK from that tag. Pull requests build and test with read permissions.
A successful push to main or manual run on main publishes the complete build as one
GitHub Release. Each index points to that tag's packages. The stable index URL is
`https://github.com/yorkart/orbit-plugins/releases/latest/download/registry.json`.

## Private Git platforms

Place the plugins you intend to distribute in your own project. For a compatible internal GitLab instance, copy the gitlab plugin directory into plugins/, assign a unique permanent ID, change the display name and HTTPS origin, update SKILL.md and rebuild. The default web origin matches the API origin. For GitHub-compatible services with a separate API host, set git.webOrigin as well. Adapt endpoint paths if the internal service uses an API prefix. The SDK provides both the ID and web origin to handlers as this.platform.

Host the generated registry.json or provide your own index following the SDK schema. You can store archives separately and use any publishing pipeline. Keep all credentials in Orbit, outside the package. Reserve the IDs github and gitlab for the public platforms. Private plugins use separate namespace credentials.
