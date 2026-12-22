/**
 * Curated community plugin catalogue access.
 *
 * The catalogue is a first-class fallback source, not just a description
 * enricher: when GitHub search is rate limited, unreachable or simply finds
 * nothing, the tool answers from keyword matches over this list instead of
 * failing.
 *
 * Two cache layers, both inside the process or inside the package:
 *
 *  1. an in-memory copy with a refresh interval, so repeated calls in one run
 *     do not re-download the catalogue JSON;
 *  2. the snapshot bundled at `data/registry-snapshot.json`, used on a cold
 *     start when the network is unavailable, so a fresh install still answers
 *     with curated matches.
 *
 * The plugin deliberately keeps no state outside those two places: it does not
 * read a host home directory, does not open an environment-provided storage
 * root and writes no files. Nothing it answers with can be influenced by a
 * pre-existing file on disk.
 *
 * Entry identity comes from the repository URL: `name`, `owner` and the install
 * command are derived from the URL segments, and the install command is the
 * AGH form of the upstream one.
 */

import { readFileSync } from 'node:fs'

export const REGISTRY_URL = 'https://awesome-dsh-plugin.com/plugins.json'

/** Refresh interval for the in-memory copy. */
const TTL_MS = 30 * 60 * 1000
const TIMEOUT_MS = 2500
const SNAPSHOT_URL = new URL('../data/registry-snapshot.json', import.meta.url)

let cache = null
let snapshot = null

function remainingMs(deadline, fallbackMs) {
  if (typeof deadline !== 'number' || !Number.isFinite(deadline)) return fallbackMs
  return Math.max(250, Math.min(fallbackMs, deadline - Date.now()))
}

/** Split `https://github.com/<owner>/<repo>` into its two identity parts. */
function repoParts(url) {
  const match = /^https?:\/\/github\.com\/([^/?#]+)\/([^/?#]+)/i.exec(String(url ?? '').trim())
  if (match === null) return null
  return { owner: match[1], name: match[2].replace(/\.git$/i, '') }
}

/**
 * Fill the fields the catalogue consumers need, derived from the repository URL
 * rather than trusted from free-form text.
 * @param {object} plugin - Raw catalogue entry.
 * @returns {object | null} Normalised entry, or `null` when the URL is not a repository.
 */
export function hydratePlugin(plugin) {
  const repo = repoParts(plugin?.url)
  if (repo === null || repo.owner === '' || repo.name === '') return null
  return {
    name: repo.name,
    owner: repo.owner,
    url: String(plugin?.url ?? ''),
    category: String(plugin?.category ?? ''),
    description: plugin?.description !== null && typeof plugin?.description === 'object' ? plugin.description : {},
    install: `agh plugins add github:${repo.owner}/${repo.name}`,
    added: String(plugin?.added ?? ''),
    stars: Number(plugin?.stars ?? 0) || 0,
  }
}

function normalise(registry) {
  const plugins = Array.isArray(registry?.plugins)
    ? registry.plugins.map(hydratePlugin).filter(plugin => plugin !== null)
    : []
  if (plugins.length === 0) return null
  return {
    updated: String(registry?.updated ?? ''),
    count: plugins.length,
    categories: registry?.categories !== null && typeof registry?.categories === 'object' ? registry.categories : {},
    plugins,
  }
}

/**
 * Read the bundled cold-start catalogue. Parsed once per process; a missing or
 * malformed file surfaces as a plain error so the caller can report it.
 * @returns {object} Parsed catalogue.
 */
function loadSnapshot() {
  if (snapshot === null) {
    const registry = normalise(JSON.parse(readFileSync(SNAPSHOT_URL, 'utf8')))
    if (registry === null) throw new Error('bundled catalogue has no usable entries')
    snapshot = registry
  }
  return snapshot
}

/**
 * Load the curated catalogue, preferring a fresh network copy.
 * @param {{ deadline?: number }} [options] - Optional shared epoch-ms deadline for the whole tool call.
 * @returns {Promise<{ registry: object, source: 'live' | 'memory' | 'snapshot' }>} Catalogue and which layer answered.
 * @throws When neither the network nor the bundled snapshot holds a usable list.
 */
export async function loadRegistry({ deadline } = {}) {
  if (cache !== null && Date.now() - cache.at < TTL_MS) return { registry: cache.data, source: 'memory' }

  let networkError = null
  try {
    const res = await fetch(REGISTRY_URL, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(remainingMs(deadline, TIMEOUT_MS)),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const registry = normalise(await res.json())
    if (registry === null) throw new Error('catalogue payload has no usable entries')
    cache = { at: Date.now(), data: registry }
    return { registry, source: 'live' }
  } catch (error) {
    networkError = error
  }

  if (cache !== null) return { registry: cache.data, source: 'memory' }
  try {
    return { registry: loadSnapshot(), source: 'snapshot' }
  } catch (error) {
    const first = networkError instanceof Error ? networkError.message : String(networkError)
    const second = error instanceof Error ? error.message : String(error)
    throw new Error(`curated catalogue unavailable (network: ${first}; bundled snapshot: ${second})`)
  }
}
