// Replaced when this kit was built.
//
// Exported Babylon.js kits run offline and carry no external CDN origin.
// 1.x `shaders` pragma programs require a host-supplied local provider or
// origin; otherwise compilation fails closed rather than fetching remotely.

export const SHADERS_PRAGMA_PATTERN = /^1(?:\.(?:0|[1-9][0-9]*)){0,2}$/
export const DEFAULT_SHADERS_CDN_ORIGIN = null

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
      return null
    }
    if (/^(?:seed|gamut|camera|migration)\b/.test(line)) continue
    if (/^shaders\b/.test(line)) {
      const m = /^shaders\s+(\S+?);*$/.exec(line)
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
  if (typeof legacyShadersOrigin === 'string' && legacyShadersOrigin.trim()) {
    const origin = legacyShadersOrigin.replace(/\/+$/, '')
    const baseUrl = `${origin}/${version}`
    return {
      ...parsed,
      kind: 'host-url',
      baseUrl,
      manifestUrl: `${baseUrl}/effects/manifest.json`,
      effectBundleUrl: (namespace, name) => `${baseUrl}/effects/${namespace}/${name}.js`,
    }
  }
  throw new Error(`Offline export kit cannot fetch 1.x shaders for 'shaders ${version}' without a local provider`)
}

export async function compileDslWithPragma (core, dsl, {
  legacyShadersOrigin = null,
  legacyShadersProvider = null,
  legacyEditions = null,
} = {}) {
  const pragmaVersion = extractShadersPragma(dsl, core)
  if (!pragmaVersion) return core.compileGraph(dsl)

  const source = resolveShadersPragmaSource(pragmaVersion, { legacyShadersOrigin, legacyShadersProvider })
  if (typeof core?.createLegacyEdition !== 'function' ||
      typeof core?.withLegacyEdition !== 'function' ||
      typeof core?.registerLegacyEffectInEdition !== 'function') {
    throw new Error(`shaders ${pragmaVersion}: vendored engine core does not support isolated 1.x editions`)
  }
  const editions = legacyEditions || new Map()
  let edition = editions.get(pragmaVersion)
  if (!edition) {
    edition = core.createLegacyEdition(pragmaVersion, source, core.stdEnums)
    editions.set(pragmaVersion, edition)
  }
  if (!edition.manifest) {
    if (edition.source.manifest) {
      edition.manifest = edition.source.manifest
    } else if (edition.source.manifestUrl) {
      const res = await fetch(edition.source.manifestUrl)
      if (!res.ok) throw new Error(`Failed to fetch 1.x manifest ${edition.source.manifestUrl}: HTTP ${res.status}`)
      edition.manifest = await res.json()
    } else {
      throw new Error(`No manifest available for shaders ${pragmaVersion}`)
    }
  }
  if (typeof core.registerLegacyManifestStarterOps === 'function') {
    core.registerLegacyManifestStarterOps(edition)
  }
  const graph = core.withLegacyEdition(edition, () => core.compileGraph(dsl))
  if (graph && typeof graph === 'object' && !graph.shaders) {
    graph.shaders = pragmaVersion
  }
  return graph
}
