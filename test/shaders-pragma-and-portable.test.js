import assert from 'node:assert/strict'
import test from 'node:test'

const pragmaMod = '../src/runtime/shadersPragma.js'
const portableMod = '../src/runtime/portableAdmission.js'

test('shadersPragma parses all three 1.x precisions, resolves CDN/host sources, and isolates compilation', async () => {
  const {
    parseShadersPragma,
    extractShadersPragma,
    resolveShadersPragmaSource,
    compileDslWithPragma,
  } = await import(pragmaMod)

  assert.deepEqual(parseShadersPragma('1'), { version: '1', precision: 'major', pathSegment: '/1/' })
  assert.deepEqual(parseShadersPragma('1.0'), { version: '1.0', precision: 'minor', pathSegment: '/1.0/' })
  assert.deepEqual(parseShadersPragma('1.0.353'), { version: '1.0.353', precision: 'patch', pathSegment: '/1.0.353/' })
  for (const bad of ['0', '2', '1.01', '1.0.0.1', '']) {
    assert.throws(() => parseShadersPragma(bad), /shaders pragma/i, bad)
  }

  assert.equal(extractShadersPragma('search synth\nshaders 1\nnoise().write(o0)'), '1')
  assert.equal(extractShadersPragma('search synth\nshaders 1.0\nnoise().write(o0)'), '1.0')
  assert.equal(extractShadersPragma('search synth\nshaders 1.0.353;\nnoise().write(o0)'), '1.0.353')
  assert.equal(extractShadersPragma('shaders 1\nsearch synth\nnoise().write(o0)'), null)
  assert.equal(extractShadersPragma('search synth\nnoise().write(o0)'), null)

  const offlineOverlay = await import('../export-kit/overlay/shadersPragma.js')
  assert.equal(offlineOverlay.DEFAULT_SHADERS_CDN_ORIGIN, null)
  assert.throws(() => offlineOverlay.resolveShadersPragmaSource('1.0'), /offline export kit/i)

  const cdn = resolveShadersPragmaSource('1.0.353')
  assert.equal(cdn.manifestUrl, 'https://shaders.noisedeck.app/1.0.353/effects/manifest.json')

  let activeEdition = null
  const mockCore = {
    stdEnums: {},
    extractShadersPragma (dsl) {
      const m = /^\s*shaders\s+(1(?:\.(?:0|[1-9][0-9]*)){0,2})\s*$/m.exec(dsl)
      return m ? m[1] : null
    },
    createLegacyEdition (version, source) {
      return { version, source, manifest: null, manifestPromise: null, loadedEffects: new Map(), loadingPromises: new Map(), registered: [] }
    },
    registerLegacyManifestStarterOps () {},
    registerLegacyEffectInEdition (edition, effect) {
      edition.registered.push(`${effect.namespace}/${effect.name}`)
    },
    withLegacyEdition (edition, fn) {
      const prev = activeEdition
      activeEdition = edition
      try { return fn() } finally { activeEdition = prev }
    },
    compileGraph (dsl) {
      return {
        dsl,
        shaders: activeEdition ? activeEdition.version : undefined,
        editionEffects: activeEdition ? [...activeEdition.registered] : ['v2'],
        passes: [],
        textures: new Map(),
        programs: {},
      }
    },
  }

  const provider = (version) => ({
    manifest: { 'synth/noise': { starter: true }, 'filter/blur': { starter: false } },
    async loadEffect (effectId) {
      return { func: effectId.split('/')[1], version, shaders: { main: { glsl: 'void main(){}' } } }
    },
  })

  const editions = new Map()
  for (const version of ['1', '1.0', '1.0.353']) {
    const graph = await compileDslWithPragma(
      mockCore,
      `search synth, filter\nshaders ${version}\nnoise().blur().write(o0)`,
      { legacyShadersProvider: provider, legacyEditions: editions },
    )
    assert.equal(graph.shaders, version)
    assert.deepEqual(graph.editionEffects.sort(), ['filter/blur', 'synth/noise'])
  }

  // Fail closed when core lacks isolated 1.x edition support
  await assert.rejects(
    () => compileDslWithPragma({ compileGraph () {} }, 'search synth\nshaders 1.0\nnoise().write(o0)'),
    /shaders 1\.0.*isolated 1\.x/i,
  )
})

test('validatePortableDefinition refuses unsupported format/version fail-closed and preserves metadata', async () => {
  const {
    PORTABLE_FORMAT,
    PORTABLE_VERSION,
    validatePortableDefinition,
    buildRegistrationArgs,
    isStarterDefinition,
  } = await import(portableMod)

  assert.equal(PORTABLE_FORMAT, 'noisemaker-portable-effect')
  assert.equal(PORTABLE_VERSION, 2)

  assert.throws(
    () => validatePortableDefinition({ format: PORTABLE_FORMAT, version: 3, passes: { main: { program: 'main' } } }),
    /version/i,
  )
  assert.throws(
    () => validatePortableDefinition({ format: 'wrong-format', version: 2, passes: [] }),
    /format/i,
  )
  assert.throws(
    () => validatePortableDefinition({ format: PORTABLE_FORMAT, version: 1, passes: [] }),
    /version/i,
  )

  const normalized = validatePortableDefinition({
    format: PORTABLE_FORMAT,
    version: 2,
    func: 'customV2',
    tiling: 'exact',
    samplingRadius: 0,
    loopLevel: 'exact',
    cooperatingGroups: [{ group: 'particle', role: 'owner', resources: { global_xyz: 'write' } }],
    includes: ['shared/hash.glsl'],
    passes: { main: { program: 'main', inputs: {}, outputs: { color: 'outputTex' } } },
  })
  assert.equal(Array.isArray(normalized.passes), true)
  assert.equal(normalized.passes[0].name, 'main')
  assert.equal(normalized.tiling, 'exact')

  const overlapNorm = validatePortableDefinition({
    format: PORTABLE_FORMAT,
    version: 2,
    func: 'overlapV2',
    tiling: 'overlap',
    samplingRadius: { max: [{ px: 4, renderScale: true }, { param: 'radius', scale: 1.5, min: 0, max: 16 }] },
    loopLevel: 'noise',
    globals: { radius: { type: 'float', default: 2 } },
    passes: { main: { program: 'main', inputs: {}, outputs: { color: 'outputTex' } } },
  })
  assert.equal(overlapNorm.tiling, 'overlap')
  assert.equal(overlapNorm.loopLevel, 'noise')

  const noneNorm = validatePortableDefinition({
    format: PORTABLE_FORMAT,
    version: 2,
    func: 'noneV2',
    tiling: 'none',
    tilingReason: 'reads frame history',
    passes: { main: { program: 'main', inputs: {}, outputs: { color: 'outputTex' } } },
  })
  assert.equal(noneNorm.tiling, 'none')

  for (const badDef of [
    { format: PORTABLE_FORMAT, version: 2, tiling: 'supported', passes: [] },
    { format: PORTABLE_FORMAT, version: 2, tiling: 'overlap', passes: [] },
    { format: PORTABLE_FORMAT, version: 2, tiling: 'overlap', samplingRadius: 1, tilingReason: 'forbidden', passes: [] },
    { format: PORTABLE_FORMAT, version: 2, tiling: 'overlap', samplingRadius: -1, passes: [] },
    { format: PORTABLE_FORMAT, version: 2, tiling: 'overlap', samplingRadius: {}, passes: [] },
    { format: PORTABLE_FORMAT, version: 2, tiling: 'overlap', globals: { r: { type: 'float', default: 1 } }, samplingRadius: { param: 'missing' }, passes: [] },
    { format: PORTABLE_FORMAT, version: 2, tiling: 'overlap', samplingRadius: { max: [] }, passes: [] },
    { format: PORTABLE_FORMAT, version: 2, tiling: 'exact', samplingRadius: 2, passes: [] },
    { format: PORTABLE_FORMAT, version: 2, tiling: 'exact', tilingReason: 'forbidden', passes: [] },
    { format: PORTABLE_FORMAT, version: 2, tiling: 'none', passes: [] },
    { format: PORTABLE_FORMAT, version: 2, tiling: 'none', tilingReason: 'stateful', samplingRadius: 1, passes: [] },
    { format: PORTABLE_FORMAT, version: 2, samplingRadius: 1, passes: [] },
    { format: PORTABLE_FORMAT, version: 2, loopLevel: 'frame', passes: [] },
  ]) {
    assert.throws(() => validatePortableDefinition(badDef), TypeError)
  }

  const allChoices = {}
  const args = buildRegistrationArgs({
    ns: 'synth',
    func: 'metaTest',
    globals: {
      seedOffset: { type: 'int', default: 1, inheritsSeed: true },
      overlay: { type: 'surface', default: 'none', unset: 'black', ui: { category: 'input', control: 'surface' } },
      mode: { type: 'int', default: 0, displayOrder: ['b', 'a'], choices: { a: 0, b: 1 } },
    },
    allChoices,
  })
  assert.equal(args.find((a) => a.name === 'seedOffset').inheritsSeed, true)
  assert.equal(args.find((a) => a.name === 'overlay').unset, 'black')
  assert.deepEqual(args.find((a) => a.name === 'overlay').ui, { category: 'input', control: 'surface' })
  assert.deepEqual(args.find((a) => a.name === 'mode').displayOrder, ['b', 'a'])

  assert.equal(isStarterDefinition({ starter: true, passes: [{ inputs: { src: 'inputTex' } }] }), true)
  assert.equal(isStarterDefinition({ starter: false, passes: [{ inputs: {} }] }), false)
  assert.equal(isStarterDefinition({ passes: [{ inputs: { xyz: 'inputXyz' } }] }), false)
  assert.equal(isStarterDefinition({ passes: [{ inputs: { s: 'selfTex' } }] }), true)
  assert.equal(isStarterDefinition({ passes: [{ inputs: { s: 'feedback' } }] }), true)
  assert.equal(isStarterDefinition({ starter: false, passes: [{ inputs: { s: 'selfTex' } }] }), false)
  assert.equal(isStarterDefinition({ passes: [{ inputs: {} }] }), true)
  assert.equal(isStarterDefinition({ passes: { main: { inputs: { s: 'selfTex' } } } }), true)
  assert.equal(isStarterDefinition({ passes: { main: { inputs: { g: 'inputGeo' } } } }), false)
})
