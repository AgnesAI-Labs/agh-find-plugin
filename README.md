# Find plugin for AGH

An AGH community plugin that answers "is there a plugin for this?" from inside the
agent. It searches the public GitHub `agh-plugin` topic, ranks the matches by
stars, and returns a description plus a ready-to-run `agh plugins add` command
for each hit.

<img src="assets/demo-en.png" alt="find_agh_plugin in action" width="640">

## What it registers

| Surface | Name | Description |
| --- | --- | --- |
| tool | `find_agh_plugin` | GitHub repository search over the `agh-plugin` topic, ranked by stars, with curated descriptions and install commands. |

The tool is read-only, non-destructive, concurrency-safe and open-world (results
come from GitHub and the curated catalogue).

## Install

```sh
agh plugins add ./agh-find-plugin-0.4.0.tgz --yes
```

## Usage

Ask the agent in plain language — it calls `find_agh_plugin` on its own when
plugin discovery helps:

- "What terminal TUI plugins are there?"
- "I want a notification when a task finishes — any plugin for that?"
- "Find me something for reviewing git diffs."

Or call the tool directly:

```json
{
  "query": "wechat notifications",
  "limit": 8,
  "lang": "zh"
}
```

- `query` (required) — keywords describing the capability. English and Chinese
  both work; the curated list carries bilingual descriptions.
- `limit` — 1 to 20 results, default 8.
- `lang` — `en` or `zh`, picks the curated description language, default `en`.

Each result carries the plugin name, star count, a one-line description, the
repository URL, and an install command such as
`agh plugins add github:owner/name`. Plugins are third-party code: review the
source and pin a commit rather than installing blind.

## Where the data comes from

- **GitHub search** scoped to the public [`agh-plugin` topic](https://github.com/topics/agh-plugin),
  fetched from `https://api.github.com/search/repositories`. The topic is
  declared once, in `src/github.mjs`, so the query and this page cannot drift
  apart. Results are cached per query for five minutes; failures for one minute,
  so a retry loop cannot burn quota.
- **Curated catalogue** at `https://awesome-dsh-plugin.com/plugins.json`. When a
  GitHub match is also listed there, its hand-written bilingual description
  replaces the GitHub one. Ranking is untouched by the enrichment. Entry names
  and install commands are derived from each entry's repository URL, and the
  descriptions shipped with this package are normalised for an AGH audience.

No result is ever presented as verified or audited. Star counts and descriptions
reflect the upstream repositories, not an endorsement.

## Rate limits, credentials and offline fallback

GitHub's search API allows only 10 requests/minute per public IP when
unauthenticated, and that quota is shared by every host behind the same egress IP
(carrier CGNAT, corporate NAT, …), so a search can fail with `HTTP 403` for
reasons outside your control.

- `GITHUB_TOKEN` is optional. It is resolved through the host credentials
  service when the host exposes one, and otherwise read from the environment for
  that single request. Authenticated search allows 30 req/min and is
  account-scoped, so it is immune to shared-IP exhaustion. The value is used only
  for the GitHub request and is never logged, echoed in results or stored.
- A rate-limited or failed request is retried once, then the tool degrades to
  keyword matches from the curated catalogue and says so in the note instead of
  returning an error. A live search that simply matches nothing degrades the same
  way, so an empty topic does not look like a failure.
- The catalogue is cached **in memory** for 30 minutes. On a cold start, or when
  the catalogue host is unreachable, the lookup falls back to the snapshot
  bundled at `data/registry-snapshot.json` (176 entries), so a fresh install with
  no network still answers with curated matches.
- The plugin reads and writes no host files: no home directory, no cache
  directory, no state inherited from a previous run. Only when both the network
  and the bundled snapshot are unreadable does the tool return `isError: true`
  with both reasons.

A system proxy or VPN accelerator is invisible to Node's `fetch` unless the host
process was started with `NODE_USE_ENV_PROXY=1` (or `--use-env-proxy`); the error
text names that trap when proxy variables are set but not honoured.

## Development

```sh
node --check index.mjs
node --check src/github.mjs
node --check src/registry.mjs
```

The plugin has no runtime dependencies beyond Node.js 22+ (`fetch`,
`AbortSignal.any`).

## License

MIT
