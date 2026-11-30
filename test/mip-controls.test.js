// Port-side coverage for the upstream texture policies:
// authorable 2D `mipmaps` (full chain allocation + per-frame regeneration) and `persistent`
// (contents preserved through recreation at a new size). Mirrors the upstream
// shaders/tests/test_mip_controls.js Pipeline/backend parts against the vendored v1.0.182
// Pipeline, using the same stub-engine patterns as backend-capabilities.test.js. The
// definition-validator and 3D `filter` parts live engine-side (bundle-internal; the port's
// createTexture3D path throws — no shipped effect uses a real 3D texture) and are recorded in
// the STATUS sync section instead.
import assert from 'node:assert/strict'
import test from 'node:test'

import { BabylonBackend } from '../src/runtime/babylonBackend.js'
import { ThinEngine } from '@babylonjs/core/Engines/thinEngine.js'

// Recording stub backend: records createTexture/destroyTexture/copyTexture calls, keeps
// plain records in `textures` (same shape the vendored Pipeline reads: width/height/format/
// mipmaps/mipLevels/persistent/is3D).
function makeRecordingBackend () {
  const backend = Object.create(BabylonBackend.prototype)
  backend.textures = new Map()
  backend.created = []
  backend.destroyed = []
  backend.copies = []
  backend.createTexture = (id, spec) => {
    backend.created.push({ id, spec })
    const rec = {
      id, width: spec.width, height: spec.height, format: spec.format,
      mipmaps: spec.mipmaps === true,
      mipLevels: spec.mipmaps === true ? Math.max(1, Math.floor(Math.log2(Math.max(1, spec.width, spec.height))) + 1) : 1,
      persistent: spec.persistent === true
    }
    backend.textures.set(id, rec)
    return rec
  }
  backend.createTexture3D = (id, spec) => {
    backend.created.push({ id, spec, is3D: true })
    const rec = { id, width: spec.width, height: spec.height, depth: spec.depth, format: spec.format, is3D: true }
    backend.textures.set(id, rec)
    return rec
  }
  backend.destroyTexture = (id) => {
    backend.destroyed.push(id)
    backend.textures.delete(id)
  }
  backend.copyTexture = (srcId, dstId) => backend.copies.push([srcId, dstId])
  return backend
}

function makeFakeEngine () {
  return {
    createRenderTargetTexture: (size, options) => ({
      texture: { getEngine: () => fakeEngineRef, dispose: () => {} },
      dispose: () => {}
    })
  }
}
const fakeEngineRef = makeFakeEngine()

test('Pipeline (v1.0.182) passes mipmaps/persistent policy fields to backend texture creation', async () => {
  const { bootEngine } = await import('../vendor/engine.mjs')
  const { Pipeline } = await bootEngine()

  const backend = makeRecordingBackend()
  const graph = {
    passes: [],
    textures: new Map([
      ['probe_acc', { width: 'screen', height: 'screen', format: 'rgba16f', mipmaps: true, persistent: true }],
      ['probe_scratch', { width: 'screen', height: 'screen', format: 'rgba16f' }]
    ]),
    surfaces: new Map()
  }
  const pipeline = new Pipeline(graph, backend)
  pipeline.width = 256
  pipeline.height = 256
  pipeline.recreateTextures()

  const acc = backend.textures.get('probe_acc')
  assert.ok(acc, 'mipmapped persistent texture must be created')
  assert.equal(acc.mipmaps, true, 'record must expose mipmaps (queryable)')
  assert.ok(acc.mipLevels > 1, 'record must expose the allocated mip level count')
  assert.equal(acc.persistent, true, 'record must expose persistent (queryable)')

  const scratch = backend.textures.get('probe_scratch')
  assert.equal(scratch.mipmaps, false, 'plain texture must not gain a mip chain')
  assert.equal(scratch.persistent, false, 'plain texture must not gain persistence')

  // Global surfaces: the spec's policy fields propagate to both surface halves.
  graph.textures.set('global_o0', { width: 'screen', height: 'screen', format: 'rgba16f', mipmaps: true, persistent: true })
  pipeline.createSurfaces()
  for (const id of ['global_o0_read', 'global_o0_write']) {
    const rec = backend.textures.get(id)
    assert.ok(rec, `${id} must be created`)
    assert.equal(rec.mipmaps, true, `${id} must carry mipmaps`)
    assert.equal(rec.mipLevels > 1, true, `${id} must carry the allocated mip level count`)
    assert.equal(rec.persistent, true, `${id} must carry persistent`)
  }
})

test('persistent textures preserve contents across recreation; plain textures do not', async () => {
  const { bootEngine } = await import('../vendor/engine.mjs')
  const { Pipeline } = await bootEngine()

  const backend = makeRecordingBackend()
  const graph = {
    passes: [],
    textures: new Map([
      ['probe_acc', { width: 'screen', height: 'screen', format: 'rgba16f', persistent: true }],
      ['probe_scratch', { width: 'screen', height: 'screen', format: 'rgba16f' }]
    ]),
    surfaces: new Map()
  }
  const pipeline = new Pipeline(graph, backend)
  pipeline.width = 256
  pipeline.height = 256
  pipeline.recreateTextures()
  backend.copies.length = 0

  // Resize → recreateTextures: persistent texture must be copied out and back; the plain
  // texture must be destroyed/recreated without any copies.
  backend.textures.get('probe_acc').persistent = true
  pipeline.width = 128
  pipeline.height = 128
  pipeline.recreateTextures()

  const accCopies = backend.copies.filter(([src, dst]) => src === 'probe_acc' || dst === 'probe_acc')
  assert.ok(accCopies.length >= 2,
    `persistent recreation must copy old content out and back: ${JSON.stringify(backend.copies)}`)
  assert.deepEqual(accCopies[0], ['probe_acc', 'probe_acc__preserve_tmp'])
  const scratchCopies = backend.copies.filter(([src, dst]) => src === 'probe_scratch' || dst === 'probe_scratch')
  assert.equal(scratchCopies.length, 0,
    'non-persistent texture must be recreated without content preservation')
  assert.ok(backend.destroyed.includes('probe_scratch'), 'plain texture must still be recreated')
  assert.ok(backend.textures.has('probe_scratch'), 'plain texture must exist after recreation')
})

test('copyTexture carries the blit-equivalent level-0 texelFetch mapping (src/dst ratio, both directions)', () => {
  const backend = Object.create(BabylonBackend.prototype)
  const bindPasses = []
  backend.textures = new Map()
  backend._copyWrapper = { name: 'copy' }
  backend.engine = { setAlphaMode: () => {} }
  // copyTexture renders through the raw-FBO path (no EffectRenderer — an RTT unbind would
  // fire Babylon's auto-mipgen on a mipmapped target); capture the bind-pass scratch it sets.
  backend._renderToTextureTarget = function () { bindPasses.push({ ...this._bindPass }) }
  const src = { thin: {}, width: 64, height: 64 }
  const dstSame = { thin: {}, rtw: {}, width: 64, height: 64 }
  const dstBig = { thin: {}, rtw: {}, width: 128, height: 128 }
  const dstSmall = { thin: {}, rtw: {}, width: 32, height: 32 }
  backend.textures.set('a', src)
  backend.textures.set('same', dstSame)
  backend.textures.set('big', dstBig)
  backend.textures.set('small', dstSmall)

  backend.copyTexture('a', 'same')
  backend.copyTexture('a', 'big')
  backend.copyTexture('a', 'small')
  assert.deepEqual(bindPasses[0].__copyScale, [1, 1], 'same-size copy must use the 1:1 texelFetch mapping')
  assert.deepEqual(bindPasses[1].__copyScale, [0.5, 0.5], 'upscale copy must carry the src/dst ratio (blit NEAREST rule)')
  assert.deepEqual(bindPasses[2].__copyScale, [2, 2], 'downscale copy must carry the src/dst ratio (blit NEAREST rule)')
  assert.equal(backend._bindPass, null, 'bind pass scratch must be cleared')
})

test('_renderToTextureTarget binds a raw FBO, sets the full-target viewport, and never routes through EffectRenderer', () => {
  const backend = Object.create(BabylonBackend.prototype)
  const GL = { FRAMEBUFFER: 0x8d40, COLOR_ATTACHMENT0: 0x8ce0, TEXTURE_2D: 0x0de1 }
  const calls = { viewport: [], fboTex: 0 }
  const gl = Object.assign({
    createFramebuffer: () => ({ fbo: 1 }),
    bindFramebuffer: () => {},
    framebufferTexture2D: () => { calls.fboTex++ },
    viewport: (...a) => calls.viewport.push(a),
    getParameter: (p) => null
  }, GL)
  backend.gl = gl
  backend.engine = { wipeCaches: () => {} }
  const glTex = { tex: 1 }
  const outRec = { id: 'mip0', internal: { _hardwareTexture: { underlyingResource: glTex } }, width: 32, height: 1024, mipmaps: true }
  backend.textures = new Map([['mip0', outRec]])
  backend._bindPass = { id: 'p' }
  backend._bindState = {}
  let drew = 0
  backend._drawFullscreenInto = () => { drew++ }
  backend.effectRenderer = { render: () => { throw new Error('EffectRenderer.render must not run for a mipmapped target') } }

  backend._renderToTextureTarget(outRec, { wrapper: {} })
  assert.equal(drew, 1)
  assert.equal(calls.fboTex, 1)
  assert.deepEqual(calls.viewport, [[0, 0, 32, 1024]], 'viewport must be the TARGET full size (viewportTex precedence)')
  // second call reuses the cached FBO
  backend._renderToTextureTarget(outRec, { wrapper: {} })
  assert.equal(calls.fboTex, 1)
})

test('executePass renders mipmapped outputs through the raw path and plain outputs through EffectRenderer', () => {
  const backend = Object.create(BabylonBackend.prototype)
  backend.textures = new Map()
  const routed = []
  backend.programs = new Map([['prog', { wrapper: {}, uniformTypes: {}, samplerSet: new Set(), hasCustomVertex: false }]])
  backend.engine = { setAlphaMode: () => {}, wipeCaches: () => {} }
  backend._resolveAlphaMode = () => 0
  const mkRec = (mipmaps) => ({ thin: {}, rtw: {}, width: 32, height: 32, mipmaps })
  backend.textures.set('plain', mkRec(false))
  backend.textures.set('mipped', mkRec(true))
  backend.effectRenderer = { render: (w, rtw) => routed.push(['effect', rtw === undefined ? null : 'rtw']) }
  backend._renderToTextureTarget = function (rec) { routed.push(['raw', rec.mipmaps]) }
  const mkPass = (output) => ({ id: 'p', program: 'prog', outputs: { color: output }, inputs: {}, blend: 'none' })
  backend.executePass(mkPass('plain'), {})
  backend.executePass(mkPass('mipped'), {})
  assert.deepEqual(routed, [['effect', 'rtw'], ['raw', true]], 'plain targets keep EffectRenderer; mipmapped targets go raw')
})

test('generateMipmaps blits each adjacent mip level pair and skips non-mipmapped textures', () => {
  const backend = Object.create(BabylonBackend.prototype)
  const log = []
  const GL = {
    READ_FRAMEBUFFER: 0x8ca8,
    DRAW_FRAMEBUFFER: 0x8ca9,
    READ_FRAMEBUFFER_BINDING: 0x8caa,
    DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
    COLOR_ATTACHMENT0: 0x8ce0,
    TEXTURE_2D: 0x0de1,
    COLOR_BUFFER_BIT: 0x4000,
    NEAREST: 0x2600
  }
  const prevRead = { binding: 'engine-read' }
  const prevDraw = { binding: 'engine-draw' }
  const fboRead = { fbo: 'mip-read' }
  const fboDraw = { fbo: 'mip-draw' }
  const gl = Object.assign({
    createFramebuffer: () => fboRead,
    getParameter: (p) => (p === GL.READ_FRAMEBUFFER_BINDING ? prevRead : prevDraw),
    bindFramebuffer: (target, fbo) => log.push(['bind', target, fbo]),
    framebufferTexture2D: (target, attachment, texTarget, tex, level) => log.push(['attach', tex, level]),
    blitFramebuffer: (sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, mask, filter) => log.push(['blit', [sx1, sy1], [dx1, dy1], filter])
  }, GL)
  backend.gl = gl
  backend.textures = new Map()
  const mipTex = { mipmaps: true, mipLevels: 4, width: 8, height: 8, internal: { _hardwareTexture: { underlyingResource: { tex: 'mip' } } } }
  const plainTex = { mipmaps: false, mipLevels: 1, width: 8, height: 8, internal: { _hardwareTexture: { underlyingResource: { tex: 'plain' } } } }
  backend.textures.set('mip', mipTex)
  backend.textures.set('plain', plainTex)

  // 8x8 → chain 8,4,2,1 = 3 adjacent blits 8→4, 4→2, 2→1.
  backend.generateMipmaps(['mip', 'plain'])
  const blits = log.filter(([op]) => op === 'blit')
  assert.deepEqual(blits.map(([, src, dst]) => [src, dst]), [
    [[8, 8], [4, 4]], [[4, 4], [2, 2]], [[2, 2], [1, 1]]
  ])
  assert.ok(blits.every(([, , , filter]) => filter === GL.NEAREST), 'blits must be NEAREST')
  assert.ok(!log.some(([op, tex]) => op === 'attach' && tex === plainTex), 'non-mipmapped textures must be skipped')
  // Bindings restored to the pre-call state.
  const binds = log.filter(([op]) => op === 'bind')
  assert.deepEqual(binds[binds.length - 2], ['bind', GL.READ_FRAMEBUFFER, prevRead])
  assert.deepEqual(binds[binds.length - 1], ['bind', GL.DRAW_FRAMEBUFFER, prevDraw])
})

test('_allocateMipChain allocates levels 1..n-1 and moves the sampler to NEAREST/LINEAR_MIPMAP_LINEAR', () => {
  const backend = Object.create(BabylonBackend.prototype)
  const log = []
  const GL = {
    TEXTURE_2D: 0x0de1,
    RGBA: 0x1908,
    READ_FRAMEBUFFER: 0x8ca8,
    DRAW_FRAMEBUFFER: 0x8ca9,
    READ_FRAMEBUFFER_BINDING: 0x8caa,
    DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
    HALF_FLOAT: 0x140b,
    RGBA16F: 0x881b,
    RGBA: 0x1908
  }
  const prevRead = { binding: 'engine-read' }
  const prevDraw = { binding: 'engine-draw' }
  const gl = Object.assign({
    getParameter: (p) => (p === GL.READ_FRAMEBUFFER_BINDING ? prevRead : prevDraw),
    bindTexture: (target, tex) => log.push(['bindTex', tex]),
    texImage2D: (target, level, internalFormat, w, h, border, format, type) => log.push(['texImage2D', level, internalFormat, w, h, format, type]),
    bindFramebuffer: (target, fbo) => log.push(['bindFbo', target, fbo])
  }, GL)
  const glTex = { tex: 'level0' }
  const internal = { _hardwareTexture: { underlyingResource: glTex } }
  backend.gl = gl
  backend.engine = {
    _getRGBABufferInternalSizedFormat: (type, format) => (type === GL.HALF_FLOAT ? GL.RGBA16F : GL.RGBA16F),
    _getWebGLTextureType: (type) => (type === GL.HALF_FLOAT ? 0x140b : type),
    updateTextureSamplingMode: (mode, tex, genMips) => log.push(['sampling', mode, genMips])
  }
  backend.engine.resetTextureCache = () => log.push(['resetCache'])

  backend._allocateMipChain(internal, 8, 8, { type: GL.HALF_FLOAT }, 4)
  const levels = log.filter(([op]) => op === 'texImage2D')
  assert.deepEqual(levels.map(([, level, fmt, w, h]) => [level, fmt, w, h]), [
    [1, GL.RGBA16F, 4, 4], [2, GL.RGBA16F, 2, 2], [3, GL.RGBA16F, 1, 1]
  ])
  assert.ok(levels.every((entry) => entry[5] === GL.RGBA && entry[6] === 0x140b), 'GL type must be the translated HALF_FLOAT (0x140b), not Babylon\'s enum (2)')
  const sampling = log.filter(([op]) => op === 'sampling')
  assert.deepEqual(sampling, [['sampling', 6, false]], 'sampler must be NEAREST/LINEAR_MIPMAP_LINEAR without gl.generateMipmap')
  assert.equal(internal.generateMipMaps, true)
  // Bindings restored.
  const fboBinds = log.filter(([op]) => op === 'bindFbo')
  assert.deepEqual(fboBinds[fboBinds.length - 2], ['bindFbo', GL.READ_FRAMEBUFFER, prevRead])
  assert.deepEqual(fboBinds[fboBinds.length - 1], ['bindFbo', GL.DRAW_FRAMEBUFFER, prevDraw])
})

test('_allocateMipChain passes gl.RED for single-channel formats and gl.RGBA for RGBA formats', () => {
  const gl = {
    TEXTURE_2D: 0x0de1,
    READ_FRAMEBUFFER: 0x8ca8,
    DRAW_FRAMEBUFFER: 0x8ca9,
    READ_FRAMEBUFFER_BINDING: 0x8caa,
    DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
    RED: 0x1903,
    RGBA: 0x1908,
    R8: 0x8229,
    R16F: 0x822d,
    R32F: 0x822e,
    RGBA8: 0x8058,
    RGBA16F: 0x881a,
    RGBA32F: 0x8814,
    UNSIGNED_BYTE: 0x1401,
    HALF_FLOAT: 0x140b,
    FLOAT: 0x1406,
    getParameter: () => null,
    bindTexture: () => {},
    bindFramebuffer: () => {},
    texImage2D: (...args) => calls.push(args)
  }
  const calls = []
  const fakeEngine = {
    _gl: gl,
    _webGLVersion: 2,
    _caps: { textureHalfFloatRender: true, textureFloatRender: true },
    _getRGBABufferInternalSizedFormat: ThinEngine.prototype._getRGBABufferInternalSizedFormat,
    _getInternalFormat: ThinEngine.prototype._getInternalFormat,
    _getWebGLTextureType: ThinEngine.prototype._getWebGLTextureType,
    createRenderTargetTexture: (_size, opts) => ({
      texture: {
        _hardwareTexture: { underlyingResource: { kind: 'tex', opts } },
        getEngine: () => fakeEngine,
        incrementReferences: () => {}
      }
    }),
    updateTextureSamplingMode: () => {},
    resetTextureCache: () => {}
  }

  const backend = Object.create(BabylonBackend.prototype)
  backend.gl = gl
  backend.engine = fakeEngine
  backend.textures = new Map()
  backend._clearRtw = () => {}

  const cases = [
    ['r8', gl.R8, gl.RED, gl.UNSIGNED_BYTE],
    ['r8unorm', gl.R8, gl.RED, gl.UNSIGNED_BYTE],
    ['r16f', gl.R16F, gl.RED, gl.HALF_FLOAT],
    ['r16float', gl.R16F, gl.RED, gl.HALF_FLOAT],
    ['r32f', gl.R32F, gl.RED, gl.FLOAT],
    ['r32float', gl.R32F, gl.RED, gl.FLOAT],
    ['rgba8', gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE],
    ['rgba16f', gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT],
    ['rgba32f', gl.RGBA32F, gl.RGBA, gl.FLOAT]
  ]

  for (const [format, expectedInternal, expectedBase, expectedType] of cases) {
    calls.length = 0
    backend.createTexture(`tex_${format}`, { width: 4, height: 4, format, mipmaps: true })
    assert.equal(calls.length, 2, `${format} 4x4 must allocate mip levels 1 and 2`)
    for (const call of calls) {
      assert.equal(call[2], expectedInternal, `${format} internalFormat`)
      assert.equal(call[6], expectedBase, `${format} base format must match internalFormat`)
      assert.equal(call[7], expectedType, `${format} glType`)
    }
  }
})

test('destroyTexture deletes and evicts cached _rawFbos entries across repeated resize cycles', () => {
  let fbosCreated = 0
  let fbosDeleted = 0
  const gl = {
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    TEXTURE_2D: 0x0de1,
    createFramebuffer: () => ({ id: ++fbosCreated }),
    deleteFramebuffer: () => { fbosDeleted++ },
    bindFramebuffer: () => {},
    framebufferTexture2D: () => {},
    viewport: () => {}
  }
  const backend = Object.create(BabylonBackend.prototype)
  backend.gl = gl
  backend.engine = { wipeCaches: () => {} }
  backend.textures = new Map()
  backend._rawFbos = new Map()
  backend._drawFullscreenInto = () => {}

  for (let i = 0; i < 5; i++) {
    const glTex = { id: i + 1 }
    const rec = {
      internal: { _hardwareTexture: { underlyingResource: glTex }, dispose: () => {} },
      thin: { dispose: () => {} },
      rtw: { dispose: () => {} },
      width: 64 + i,
      height: 64 + i
    }
    backend.textures.set('__nm_output', rec)
    backend._renderToTextureTarget(rec, () => {})
    assert.equal(backend._rawFbos.size, 1)
    backend.destroyTexture('__nm_output')
    assert.equal(backend._rawFbos.size, 0, `cycle ${i}: destroyTexture must evict _rawFbos entry`)
  }
  assert.equal(fbosCreated, 5)
  assert.equal(fbosDeleted, 5)
})
