/**
 * agh-find-plugin — find community plugins from inside the agent.
 *
 * Registers the `find_agh_plugin` tool: a live GitHub search over the public
 * community plugin topic (`agh-plugin`), ranked by stars. When a result is also
 * in the curated community catalogue its bilingual description is used —
 * ranking and presentation are otherwise untouched.
 *
 * Rate limits and offline use are handled instead of surfaced raw. GitHub's
 * anonymous search quota (10 req/min per public IP) is shared with every host
 * behind the same egress IP, so a search can fail for reasons the user cannot
 * control:
 *
 *  - an optional `GITHUB_TOKEN` raises the limit to 30 req/min and scopes it to
 *    the account; it is read from the host credentials service when one is
 *    exposed, and otherwise from the environment;
 *  - when GitHub is rate limited, unreachable or returns nothing, the tool
 *    degrades to keyword matches over the curated catalogue — in-memory first,
 *    then the snapshot bundled with the package — and says which source
 *    answered. No host directory is ever read or written.
 */

import { GitHubSearchRateLimited, searchGitHub } from './src/github.mjs'
import { loadRegistry } from './src/registry.mjs'

export const name = 'agh-find-plugin'

/** Tool parameters are TypeBox schemas: plain JSON objects tagged with the TypeBox kind. */
const Kind = Symbol.for('TypeBox.Kind')
const string = options => ({ [Kind]: 'String', type: 'string', ...options })
const integer = options => ({ [Kind]: 'Integer', type: 'integer', ...options })

const parameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    query: string({
      minLength: 1,
      maxLength: 300,
      description: 'Keywords describing the capability, e.g. "wechat notifications", "TUI", "跨会话记忆".',
    }),
    limit: integer({
      minimum: 1,
      maximum: 20,
      default: 8,
      description: 'Maximum number of results to return (1-20, default 8).',
    }),
    lang: string({
      enum: ['en', 'zh'],
      default: 'en',
      description: "Preferred language for curated descriptions (e.g. 'en', 'zh'). Defaults to 'en'.",
    }),
  },
  required: ['query'],
  additionalProperties: false,
}

const meta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: true,
}

const DESCRIPTION_MAX_CHARS = 240
const DEFAULT_LIMIT = 8
const MAX_LIMIT = 20
/** Whole-call budget shared by the search, the retry and the catalogue fallback. */
const CALL_BUDGET_MS = 7500
const TOKEN_REF = 'GITHUB_TOKEN'

const LIVE_NOTE =
  'Live GitHub plugin-topic search, ranked by stars. All plugins are third-party code — review the source ' +
  'and pin a commit when installing. Browse the curated list at https://awesome-dsh-plugin.com'

function text(value) {
  return { content: [{ type: 'text', text: value }] }
}

function failure(value) {
  return { content: [{ type: 'text', text: value }], isError: true }
}

function clampLimit(value) {
  const numeric = Number(value)
  if (!Number.isInteger(numeric)) return DEFAULT_LIMIT
  return Math.min(Math.max(numeric, 1), MAX_LIMIT)
}

function tokenize(query) {
  return String(query).toLowerCase().split(/[\s,，、]+/u).map(part => part.trim()).filter(part => part.length > 0)
}

function truncate(value, max) {
  const normalized = String(value ?? '').replace(/\s+/gu, ' ').trim()
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`
}

/**
 * Optional GitHub token. The host credentials service wins when it is exposed
 * and resolves the reference; otherwise the documented environment variable is
 * used. Either way a missing or failing source is simply anonymous search.
 * @param {object} ctx - Host plugin context.
 * @returns {Promise<string | undefined>} Token, or undefined for anonymous search.
 */
async function resolveGitHubToken(ctx) {
  try {
    const credentials = typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
    if (credentials !== undefined && typeof credentials?.resolve === 'function') {
      const resolved = await credentials.resolve(TOKEN_REF)
      if (typeof resolved?.value === 'string' && resolved.value.trim() !== '') return resolved.value.trim()
    }
  } catch {
    // Credentials service unavailable — fall through to the environment.
  }
  const raw = process.env[TOKEN_REF]
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
}

/**
 * Keyword match against the curated catalogue — the degraded source used when
 * the live search is unavailable or empty. Ranking prefers the number of
 * matched query terms (AND-ish semantics for multi-word queries), then weighted
 * score, then stars.
 * @param {object} registry - Parsed catalogue.
 * @param {string} query - User keywords.
 * @param {number} limit - Maximum results.
 * @param {string} lang - Preferred description language.
 * @returns {Array<object>} Matching entries in display order.
 */
export function searchCurated(registry, query, limit, lang) {
  const tokens = tokenize(query)
  const whole = String(query).toLowerCase().trim()
  const labels = registry.categories ?? {}
  const scored = []

  for (const plugin of registry.plugins ?? []) {
    const label = labels[plugin.category] ?? {}
    const strong = `${plugin.name ?? ''} ${plugin.owner ?? ''} ${plugin.category ?? ''} ` +
      `${label.en ?? ''} ${label.zh ?? ''} ${plugin.url ?? ''}`.toLowerCase()
    const weak = `${plugin.description?.en ?? ''} ${plugin.description?.zh ?? ''}`.toLowerCase()
    let score = 0
    let matched = 0
    if (whole.length > 0 && (strong.includes(whole) || weak.includes(whole))) {
      score += 4
      matched += 1
    }
    for (const token of tokens) {
      if (strong.includes(token)) {
        score += 3
        matched += 1
      } else if (weak.includes(token)) {
        score += 1
        matched += 1
      }
    }
    if (score > 0) scored.push({ plugin, score, matched })
  }

  scored.sort((a, b) =>
    b.matched - a.matched || b.score - a.score || Number(b.plugin.stars ?? 0) - Number(a.plugin.stars ?? 0))

  const pick = description => description?.[lang] ?? description?.en ?? description?.zh ?? ''
  return scored.slice(0, limit).map(({ plugin }) => ({
    name: String(plugin.name ?? ''),
    url: String(plugin.url ?? ''),
    description: truncate(pick(plugin.description), DESCRIPTION_MAX_CHARS),
    stars: Number(plugin.stars ?? 0),
    install: String(plugin.install ?? `agh plugins add github:${plugin.owner}/${plugin.name}`),
  }))
}

/**
 * Render the answer as plain text (the tool result surface).
 * @param {{ results: Array<object>, note: string }} result - Search outcome.
 * @returns {string} Human-readable listing.
 */
export function renderText(result) {
  const blocks = []
  if (result.results.length === 0) {
    blocks.push('No matching plugins found. Try broader keywords, or browse https://awesome-dsh-plugin.com')
  } else {
    blocks.push(result.results.map((item, index) =>
      `${index + 1}. ${item.name} ★${item.stars} — ${item.description}\n   ${item.url}\n   install: ${item.install}`,
    ).join('\n\n'))
  }
  if (result.note) blocks.push(result.note)
  return blocks.join('\n\n')
}

/**
 * Curated fallback: load the catalogue and rank keyword matches.
 * @param {string} query - User keywords.
 * @param {number} limit - Maximum results.
 * @param {string} lang - Preferred description language.
 * @param {number} deadline - Shared epoch-ms deadline.
 * @returns {Promise<{ results: Array<object>, source: string, count: number }>} Matches and the source layer.
 */
async function curatedMatches(query, limit, lang, deadline) {
  const { registry, source } = await loadRegistry({ deadline })
  return {
    results: searchCurated(registry, query, limit, lang),
    source,
    count: registry.plugins?.length ?? 0,
  }
}

/**
 * Search the community plugin ecosystem.
 * @param {{ query: string, limit?: number, lang?: string }} args - Tool arguments.
 * @param {{ signal?: AbortSignal } | undefined} exec - Host execution context.
 * @returns {Promise<{ content: Array<{ type: string, text: string }>, isError?: boolean }>} Tool result.
 */
async function execute(args, exec, ctx) {
  const deadline = Date.now() + CALL_BUDGET_MS
  const query = typeof args?.query === 'string' ? args.query.trim() : ''
  const limit = clampLimit(args?.limit)
  const lang = typeof args?.lang === 'string' && args.lang.trim() !== '' ? args.lang.trim() : 'en'
  if (query === '') return failure('find_agh_plugin needs a non-empty query describing the wanted capability.')

  const token = await resolveGitHubToken(ctx)
  let githubError = null
  let found = []
  try {
    found = await searchGitHub(query, limit, { token, signal: exec?.signal, deadline })
  } catch (error) {
    githubError = error
  }

  if (githubError === null && found.length > 0) {
    const curated = new Map()
    try {
      const { registry } = await loadRegistry({ deadline })
      for (const plugin of registry.plugins ?? []) curated.set(String(plugin.url ?? '').toLowerCase(), plugin.description)
    } catch {
      // Catalogue unavailable — GitHub descriptions only.
    }
    const results = found
      .slice()
      .sort((a, b) => b.stars - a.stars)
      .map(item => {
        const description = curated.get(String(item.url).toLowerCase())
        return {
          name: item.name,
          url: item.url,
          description: truncate(
            description ? description[lang] ?? description.en ?? item.description : item.description,
            DESCRIPTION_MAX_CHARS,
          ),
          stars: item.stars,
          install: item.install,
        }
      })
    return text(renderText({ results, note: LIVE_NOTE }))
  }

  let curated
  try {
    curated = await curatedMatches(query, limit, lang, deadline)
  } catch (registryError) {
    if (githubError === null) {
      return text(renderText({ results: [], note: 'Live GitHub search returned no matches and the curated catalogue could not be read.' }))
    }
    const githubMessage = githubError instanceof Error ? githubError.message : String(githubError)
    const registryMessage = registryError instanceof Error ? registryError.message : String(registryError)
    return failure(
      `Plugin search failed.\nGitHub search: ${githubMessage}\nCurated list: ${registryMessage}\n` +
        'Check the network or proxy settings, then retry; a GITHUB_TOKEN (host credentials or environment) ' +
        'raises the GitHub search quota.',
    )
  }

  const reason = githubError === null
    ? 'Live GitHub search returned no matches for this query'
    : githubError instanceof GitHubSearchRateLimited
      ? `GitHub search is rate limited: ${githubError instanceof Error ? githubError.message : String(githubError)}`
      : `GitHub search is unavailable: ${githubError instanceof Error ? githubError.message : String(githubError)}`
  const note = `${reason}\nShowing keyword matches from the curated community list ` +
    `(source=${curated.source}, ${curated.count} entries) — not a live star-ranked GitHub result. ` +
    'Configure a GITHUB_TOKEN (host credentials or environment) to restore live search (30 req/min authenticated).'
  return text(renderText({ results: curated.results, note }))
}

export const main = {
  inject: ['tools'],
  apply(ctx) {
    if (ctx.tools === undefined || typeof ctx.tools.register !== 'function') return
    ctx.tools.register({
      name: 'find_agh_plugin',
      description:
        'Search GitHub for community agent-harness plugins (the public `agh-plugin` topic), ranked by stars. ' +
        'Returns descriptions and ready-to-run `agh plugins add` install commands. Use when the user wants a ' +
        'capability the host does not currently have, or asks what plugins exist. Plugins are third-party code — ' +
        'advise reviewing the source and pinning a commit. Falls back to keyword matches from the curated ' +
        'community list (in-memory, then the bundled snapshot) when GitHub search is rate limited, unreachable ' +
        'or empty; the note states which source was used.',
      parameters,
      meta,
      timeoutMs: 25000,
      execute: (args, exec) => execute(args, exec, ctx),
    })
  },
}

export default main
