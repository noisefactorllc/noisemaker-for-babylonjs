/**
 * 1.x `shaders` pragma resolution and isolated edition compilation for Babylon.js hosts.
 */

export const SHADERS_PRAGMA_PATTERN = /^1(?:\.(?:0|[1-9][0-9]*)){0,2}$/
export const DEFAULT_SHADERS_CDN_ORIGIN = 'https://shaders.noisedeck.app'

export function parseShadersPragma (version) {
  if (typeof version !== 'string' || !SHADERS_PRAGMA_PATTERN.test(version)) {
    throw new Error(`Invalid shaders pragma version '${version}': expected 1, 1.0, or 1.0.353`)
  }
  const parts = version.split('.')
  const precision = parts.length === 1 ? 'major' : parts.length === 2 ? 'minor' : 'patch'
  return { version, precision, pathSegment: `/${version}/` }
}

export function extractShadersPragma (dsl, core = null) {
  if (typeof core?.extractShadersPragma === 'function') {
    return core.extractShadersPragma(dsl)
  }
  if (typeof dsl !== 'string') return null
  const lines = dsl.replace(/\/\*[\s\S]*?\*\//g, '').split(/\r?\n/)
  let sawSearch = false
  for (const rawLine of lines) {
    const line = rawLine.replace(/\/\/.*$/, '').trim()
    if (!line) continue
    if (!sawSearch) {
      if (/^search\b/.test(line)) { sawSearch = true; continue }
      if (/^shaders\b/.test(line)) {
        const m = /^shaders\s+(\S+)$/.exec(line)
        return m && SHADERS_PRAGMA_PATTERN.test(m[1]) ? m[1] : null
      }
      return null
    }
    if (/^(?:seed|gamut|camera)\b/.test(line)) continue
    if (/^shaders\b/.test(line)) {
      const m = /^shaders\s+(\S+)$/.exec(line)
      return m && SHADERS_PRAGMA_PATTERN.test(m[1]) ? m[1] : null
    }
    return null
  }
  return null
}

export function resolveShadersPragmaSource (version, { legacyShadersOrigin, legacyShadersProvider } = {}) {
  const parsed = parseShadersPragma(version)
  let supplied = null
  if (typeof legacyShadersProvider === 'function') {
    supplied = legacyShadersProvider(version, parsed)
  } else if (legacyShadersProvider instanceof Map) {
    supplied = legacyShadersProvider.get(version) ?? legacyShadersProvider.get('*') ?? null
  } else if (legacyShadersProvider && typeof legacyShadersProvider === 'object') {
    supplied = Object.hasOwn(legacyShadersProvider, version)
      ? legacyShadersProvider[version]
      : (Object.hasOwn(legacyShadersProvider, '*') ? legacyShadersProvider['*'] : null)
  }

  if (typeof supplied === 'string') {
    const baseUrl = supplied.replace(/\/+$/, '')
    return {
      ...parsed,
      kind: 'host-url',
      baseUrl,
      manifestUrl: `${baseUrl}/effects/manifest.json`,
      effectBundleUrl: (namespace, name) => `${baseUrl}/effects/${namespace}/${name}.js`,
    }
  }
  if (supplied && typeof supplied === 'object') {
    const baseUrl = typeof supplied.baseUrl === 'string' ? supplied.baseUrl.replace(/\/+$/, '') : null
    return {
      ...parsed,
      kind: 'host-provider',
      baseUrl,
      manifest: supplied.manifest ?? null,
      manifestUrl: supplied.manifestUrl ?? (baseUrl ? `${baseUrl}/effects/manifest.json` : null),
      loadEffect: typeof supplied.loadEffect === 'function' ? supplied.loadEffect : null,
      effectBundleUrl: typeof supplied.effectBundleUrl === 'function'
        ? supplied.effectBundleUrl
        : (baseUrl ? (namespace, name) => `${baseUrl}/effects/${namespace}/${name}.js` : null),
    }
  }

  const origin = (legacyShadersOrigin || DEFAULT_SHADERS_CDN_ORIGIN).replace(/\/+$/, '')
  const baseUrl = `${origin}/${version}`
  return {
    ...parsed,
    kind: 'cdn',
    baseUrl,
    manifestUrl: `${baseUrl}/effects/manifest.json`,
    effectBundleUrl: (namespace, name) => `${baseUrl}/effects/${namespace}/${name}.js`,
  }
}

function collectReferencedEffectIds (core, dsl, manifest) {
  const toLoad = new Set()
  if (typeof core?.extractEffectNamesFromDsl === 'function') {
    for (const entry of core.extractEffectNamesFromDsl(dsl, manifest) || []) {
      if (entry?.effectId && Object.hasOwn(manifest, entry.effectId)) toLoad.add(entry.effectId)
    }
    if (toLoad.size > 0) return toLoad
  }

  const byNsFunc = new Map()
  for (const [id, entry] of Object.entries(manifest || {})) {
    const slash = id.indexOf('/')
    if (slash < 0) continue
    const ns = id.slice(0, slash)
    const funcName = typeof entry?.func === 'string' && entry.func ? entry.func : id.slice(slash + 1)
    byNsFunc.set(`${ns}/${funcName}`, id)
  }

  let searchNamespaces = []
  const refNames = new Set()
  const searchMatch = /^\s*search\s+([^\n]+)/m.exec(dsl)
  if (searchMatch) {
    searchNamespaces = searchMatch[1].split(',').map((s) => s.trim()).filter(Boolean)
  }
  for (const match of dsl.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)?)\s*\(/g)) {
    refNames.add(match[1])
  }

  for (const refName of refNames) {
    if (refName.startsWith('user.')) continue
    if (refName.includes('.')) {
      const [ns, name] = refName.split('.')
      const candidate = `${ns}/${name}`
      if (Object.hasOwn(manifest, candidate)) toLoad.add(candidate)
      else if (byNsFunc.has(candidate)) toLoad.add(byNsFunc.get(candidate))
      continue
    }
    for (const ns of searchNamespaces) {
      const candidate = `${ns}/${refName}`
      if (Object.hasOwn(manifest, candidate)) { toLoad.add(candidate); break }
      if (byNsFunc.has(candidate)) { toLoad.add(byNsFunc.get(candidate)); break }
    }
  }
  return toLoad
}

export async function compileDslWithPragma (core, dsl, {
  legacyShadersOrigin = null,
  legacyShadersProvider = null,
  legacyEditions = null,
} = {}) {
  const pragmaVersion = extractShadersPragma(dsl, core)
  if (!pragmaVersion) return core.compileGraph(dsl)

  if (typeof core?.createLegacyEdition !== 'function' ||
      typeof core?.withLegacyEdition !== 'function' ||
      typeof core?.registerLegacyEffectInEdition !== 'function') {
    throw new Error(`shaders ${pragmaVersion}: vendored engine core does not support isolated 1.x editions`)
  }

  const editions = legacyEditions || new Map()
  let edition = editions.get(pragmaVersion)
  if (!edition) {
    const source = typeof core.resolveShadersPragmaSource === 'function'
      ? core.resolveShadersPragmaSource(pragmaVersion, { legacyShadersOrigin, legacyShadersProvider })
      : resolveShadersPragmaSource(pragmaVersion, { legacyShadersOrigin, legacyShadersProvider })
    edition = core.createLegacyEdition(pragmaVersion, source, core.stdEnums)
    editions.set(pragmaVersion, edition)
  }

  if (!edition.manifest) {
    if (!edition.manifestPromise) {
      edition.manifestPromise = (async () => {
        if (edition.source.manifest) {
          edition.manifest = edition.source.manifest
          return edition.manifest
        }
        const url = edition.source.manifestUrl
        if (!url) throw new Error(`No manifest available for shaders ${pragmaVersion}`)
        const res = await fetch(url)
        if (!res.ok) throw new Error(`Failed to fetch 1.x manifest ${url}: HTTP ${res.status}`)
        edition.manifest = await res.json()
        return edition.manifest
      })()
    }
    try {
      await edition.manifestPromise
    } catch (err) {
      edition.manifestPromise = null
      throw err
    }
  }

  if (typeof core.registerLegacyManifestStarterOps === 'function') {
    core.registerLegacyManifestStarterOps(edition)
  }

  const toLoad = collectReferencedEffectIds(core, dsl, edition.manifest || {})
  await Promise.all([...toLoad].map(async (effectId) => {
    if (edition.loadedEffects.has(effectId)) return edition.loadedEffects.get(effectId)
    if (edition.loadingPromises.has(effectId)) return edition.loadingPromises.get(effectId)
    const [namespace, effectName] = effectId.split('/')
    const promise = (async () => {
      try {
        let effect
        if (edition.source.loadEffect) {
          const provided = await edition.source.loadEffect(effectId, { namespace, name: effectName, version: edition.version })
          if (!provided) throw new Error(`Host 1.x provider returned no effect for ${effectId}`)
          const instance = typeof provided === 'function'
            ? new provided()
            : (provided.instance ? provided.instance : provided)
          if (typeof provided === 'function' && provided.shaders && !instance.shaders) instance.shaders = provided.shaders
          effect = { namespace, name: effectName, instance }
        } else {
          if (!edition.source.effectBundleUrl) {
            throw new Error(`No effect loader available for shaders ${edition.version} (${effectId})`)
          }
          const url = edition.source.effectBundleUrl(namespace, effectName)
          const mod = await import(url)
          const exported = mod.default
          if (!exported) throw new Error(`No default export in 1.x bundle ${url}`)
          const instance = typeof exported === 'function' ? new exported() : exported
          if (typeof exported === 'function' && exported.shaders && !instance.shaders) instance.shaders = exported.shaders
          effect = { namespace, name: effectName, instance }
        }
        if (edition.manifest?.[effectId]?.starter === true && effect.instance.starter === undefined) {
          effect.instance.starter = true
        }
        core.registerLegacyEffectInEdition(edition, effect)
        edition.loadedEffects.set(effectId, effect)
        return effect
      } finally {
        edition.loadingPromises.delete(effectId)
      }
    })()
    edition.loadingPromises.set(effectId, promise)
    return promise
  }))

  const graph = core.withLegacyEdition(edition, () => core.compileGraph(dsl))
  if (graph && typeof graph === 'object' && !graph.shaders) {
    graph.shaders = pragmaVersion
  }
  return graph
}
