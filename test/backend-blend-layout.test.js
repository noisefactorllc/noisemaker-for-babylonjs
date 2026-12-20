// Port-side coverage for the BabylonBackend blend, UBO-layout and triangle-state paths:
//   - blend specs resolve to the Babylon alpha mode of the factors webgl2.js passes to
//     gl.blendFunc, identically for the GL underscore (SRC_ALPHA) and WebGPU hyphenated
//     (src-alpha) spellings, with raw factors for pairs that have no preset;
//   - _packUniformsWithLayout packs slot/component entries and byte-offset entries, and
//     both it and _setUniform unpack TypedArray vectors;
//   - _executeTriangles honors pass.cullMode and pass.clear.
import assert from 'node:assert/strict'
import test from 'node:test'

import { BabylonBackend } from '../src/runtime/babylonBackend.js'
import { Constants } from '@babylonjs/core/Engines/constants.js'
import { AlphaState as BabylonAlphaState } from '@babylonjs/core/States/alphaCullingState.js'

// GL enum values the backend passes through (WebGL2 numeric constants).
const GL = {
  ZERO: 0, ONE: 1, SRC_COLOR: 0x0300, ONE_MINUS_SRC_COLOR: 0x0301,
  DST_COLOR: 0x0306, ONE_MINUS_DST_COLOR: 0x0307,
  SRC_ALPHA: 0x0302, ONE_MINUS_SRC_ALPHA: 0x0303,
  DST_ALPHA: 0x0304, ONE_MINUS_DST_ALPHA: 0x0305,
  FUNC_ADD: 0x8006,
  DEPTH_TEST: 0x0b71, CULL_FACE: 0x0b44, FRONT: 0x0404, BACK: 0x0405, CCW: 0x0901,
  LESS: 0x0201, DEPTH_BUFFER_BIT: 0x0100, BLEND: 0x0be2, TRIANGLES: 0x0004
}

function makeBackend (extra = {}) {
  const backend = Object.create(BabylonBackend.prototype)
  backend.gl = GL
  Object.assign(backend, extra)
  return backend
}

function readFloats (bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out = []
  for (let at = 0; at + 4 <= bytes.byteLength; at += 4) out.push(view.getFloat32(at, true))
  return out
}

test('blend resolution: additive, premultiplied and combine pairs map to their Babylon preset', () => {
  const backend = makeBackend()

  // Preset identity: the mapping targets these Constants values, not ALPHA_ADD (SRC_ALPHA, ONE).
  assert.equal(Constants.ALPHA_ONEONE, 6)
  assert.equal(Constants.ALPHA_PREMULTIPLIED, 7)
  assert.equal(Constants.ALPHA_COMBINE, 2)
  assert.equal(Constants.ALPHA_ADD, 1)

  // Truthy non-array blend and the ONE/ONE pair are additive deposits: blendFunc(ONE, ONE).
  assert.equal(backend._resolveAlphaMode(true), Constants.ALPHA_ONEONE)
  assert.equal(backend._resolveAlphaMode(['one', 'one']), Constants.ALPHA_ONEONE)
  assert.equal(backend._resolveAlphaMode(['ONE', 'ONE']), Constants.ALPHA_ONEONE)

  // ONE, ONE_MINUS_SRC_ALPHA is premultiplied alpha.
  assert.equal(backend._resolveAlphaMode(['one', 'one-minus-src-alpha']), Constants.ALPHA_PREMULTIPLIED)
  assert.equal(backend._resolveAlphaMode(['ONE', 'ONE_MINUS_SRC_ALPHA']), Constants.ALPHA_PREMULTIPLIED)

  // A falsy blend disables blending.
  assert.equal(backend._resolveAlphaMode(false), Constants.ALPHA_DISABLE)
  assert.equal(backend._resolveAlphaMode(undefined), Constants.ALPHA_DISABLE)
  assert.equal(backend._resolveAlphaMode(null), Constants.ALPHA_DISABLE)
})

test('blend resolution: both factor spellings map SRC_ALPHA/ONE_MINUS_SRC_ALPHA to ALPHA_COMBINE', () => {
  const backend = makeBackend()
  const pairs = [
    ['src-alpha', 'one-minus-src-alpha'],
    ['SRC_ALPHA', 'ONE_MINUS_SRC_ALPHA'],
    ['SRC_ALPHA', 'one-minus-src-alpha'],
    ['src-alpha', 'ONE_MINUS_SRC_ALPHA']
  ]
  for (const pair of pairs) {
    assert.equal(backend._resolveAlphaMode(pair), Constants.ALPHA_COMBINE, `${pair.join(',')} must resolve to ALPHA_COMBINE`)
  }
})

test('blend resolution: a pair with no Babylon preset reports no preset and keeps its raw factors', () => {
  const backend = makeBackend()
  assert.equal(backend._resolveAlphaMode(['dst-color', 'one-minus-src-color']), null)
  assert.equal(backend._resolveAlphaMode([GL.ONE, GL.ZERO]), null)

  // With no preset, the engine receives the raw factors webgl2.js passes to gl.blendFunc.
  const alphaState = {
    enabled: [],
    modes: [],
    params: [],
    setAlphaBlend (value) { this.enabled.push(value) },
    setAlphaMode (mode) { this.modes.push(mode) },
    setAlphaBlendFunctionParameters (...args) { this.params.push(args) }
  }
  const engine = { _alphaMode: [0], alphaState, alphaCalls: [], setAlphaMode (mode) { this.alphaCalls.push(mode) } }
  backend.engine = engine
  backend._applyBlendMode(['dst', 'one-minus-src'])
  assert.deepEqual(engine.alphaCalls, [], 'a pair with no preset must not go through a Babylon preset')
  assert.deepEqual(alphaState.enabled, [true], 'a pair with no preset enables blending')
  assert.deepEqual(alphaState.params, [[GL.DST_COLOR, GL.ONE_MINUS_SRC_COLOR, GL.DST_COLOR, GL.ONE_MINUS_SRC_COLOR]])
  assert.equal(engine._alphaMode[0], -1, 'the cached alpha mode is invalidated so the next pass restores state')
})

test('blend resolution: a preset blend reaches the engine as its Babylon alpha mode', () => {
  const backend = makeBackend()
  const engine = { alphaCalls: [], setAlphaMode (mode) { this.alphaCalls.push(mode) } }
  backend.engine = engine
  backend._applyBlendMode(['one', 'one'])
  backend._applyBlendMode(true)
  backend._applyBlendMode(false)
  assert.deepEqual(engine.alphaCalls, [Constants.ALPHA_ONEONE, Constants.ALPHA_ONEONE, Constants.ALPHA_DISABLE])
})

test('UBO packing: byte-offset entries pack at their byte offsets alongside slot entries', () => {
  const backend = makeBackend()
  const uniforms = {
    scale: 2.5,
    color: [0.25, 0.5, 1],
    gain: 4
  }
  const layout = [
    { name: 'scale', offset: 0, type: 'f32' },
    { name: 'color', offset: 16, type: 'vec3' },
    { name: 'gain', slot: 2, components: 'x', type: 'f32' }
  ]
  const bytes = backend._packUniformsWithLayout(uniforms, layout, 0)
  const floats = readFloats(bytes)

  assert.ok(bytes.byteLength >= 48, 'layout size covers the slot entry at slot 2')
  assert.equal(floats[0], 2.5)
  assert.deepEqual(floats.slice(4, 7), [0.25, 0.5, 1])
  assert.equal(floats[8], 4, 'slot 2 component x lands at byte 32')
})

test('UBO packing: a byte-offset entry with no slot does not throw and invalid offsets are skipped', () => {
  const backend = makeBackend()
  const bytes = backend._packUniformsWithLayout({ scale: 1.5, bad: 9 }, [
    { name: 'scale', offset: 0, type: 'f32' },
    { name: 'bad', offset: -4, type: 'f32' }
  ])
  const floats = readFloats(bytes)
  assert.equal(floats[0], 1.5)
  assert.ok(floats.every((v, i) => i === 0 || v === 0), 'the invalid entry writes nothing')
})

test('UBO packing: a TypedArray vector packs its components, not zeros', () => {
  const backend = makeBackend()
  const uniforms = {
    uv: new Float32Array([0.5, 0.75]),
    dir: new Float32Array([1, 2, 3])
  }
  const layout = [
    { name: 'uv', slot: 0, components: 'xy', type: 'f32' },
    { name: 'dir', offset: 32, type: 'vec3' }
  ]
  const floats = readFloats(backend._packUniformsWithLayout(uniforms, layout, 0))
  assert.deepEqual(floats.slice(0, 2), [0.5, 0.75], 'slot entry takes the TypedArray components')
  assert.deepEqual(floats.slice(8, 11), [1, 2, 3], 'byte entry takes the TypedArray components')
})

test('_setUniform unpacks TypedArray vectors for vec/ivec and scalar types', () => {
  const backend = makeBackend()
  const calls = []
  const effect = {
    setFloat: (n, x) => calls.push([n, x]),
    setFloat2: (n, x, y) => calls.push([n, x, y]),
    setFloat3: (n, x, y, z) => calls.push([n, x, y, z]),
    setFloat4: (n, x, y, z, w) => calls.push([n, x, y, z, w]),
    setInt2: (n, x, y) => calls.push([n, x, y]),
    setInt3: (n, x, y, z) => calls.push([n, x, y, z])
  }
  backend._setUniform(effect, 'uColor', 'vec3', new Float32Array([0.25, 0.5, 1]))
  backend._setUniform(effect, 'uOffset', 'vec2', new Float64Array([2, 4]))
  backend._setUniform(effect, 'uTint', 'vec4', new Float32Array([0.5, 0.25, 0.125, 1]))
  backend._setUniform(effect, 'uIx', 'ivec3', new Int32Array([-2, 0, 7]))
  backend._setUniform(effect, 'uCell', 'ivec2', new Int32Array([3, 5]))
  backend._setUniform(effect, 'uWeight', 'float', new Float32Array([0.75]))

  assert.deepEqual(calls, [
    ['uColor', 0.25, 0.5, 1],
    ['uOffset', 2, 4],
    ['uTint', 0.5, 0.25, 0.125, 1],
    ['uIx', -2, 0, 7],
    ['uCell', 3, 5],
    ['uWeight', 0.75]
  ])
})

test('blend resolution: the Babylon presets configure the factors webgl2.js uses', () => {
  // Babylon's own AlphaState turns each preset into blendFuncSeparate factors.
  const applyMode = (mode) => {
    const calls = []
    const gl = {
      BLEND: GL.BLEND,
      blendColor () {},
      enable () {},
      disable () {},
      blendFuncSeparate: (srcRGB, dstRGB, srcAlpha, dstAlpha) => calls.push([srcRGB, dstRGB, srcAlpha, dstAlpha]),
      blendEquationSeparate: () => {}
    }
    const state = new BabylonAlphaState(false)
    state.setAlphaBlend(true)
    state.setAlphaMode(mode)
    state.apply(gl, 1)
    return calls[0]
  }

  assert.deepEqual(applyMode(Constants.ALPHA_ONEONE), [GL.ONE, GL.ONE, GL.ZERO, GL.ONE], 'ALPHA_ONEONE blends RGB as (ONE, ONE)')
  assert.deepEqual(applyMode(Constants.ALPHA_PREMULTIPLIED), [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE])
  assert.deepEqual(applyMode(Constants.ALPHA_COMBINE), [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE])

  // The old mapping (ALPHA_ADD) scaled every deposit by its own source alpha.
  assert.deepEqual(applyMode(Constants.ALPHA_ADD), [GL.SRC_ALPHA, GL.ONE, GL.ZERO, GL.ONE])
})

test('_executeTriangles honors cullMode and clear', () => {
  const run = (pass) => {
    const calls = []
    const gl = {
      ...GL,
      enable: (cap) => calls.push(['enable', cap]),
      disable: (cap) => calls.push(['disable', cap]),
      cullFace: (mode) => calls.push(['cullFace', mode]),
      frontFace: (mode) => calls.push(['frontFace', mode]),
      depthFunc: () => {},
      depthMask: () => {},
      clear: (bits) => calls.push(['clear', bits]),
      bindVertexArray: () => {},
      drawArrays: (mode, first, count) => calls.push(['drawArrays', mode, count])
    }
    const backend = makeBackend({
      gl,
      textures: new Map([['out', { rtw: {}, width: 8, height: 8 }]]),
      engine: { bindFramebuffer () {}, enableEffect () {}, unBindFramebuffer () {}, wipeCaches () {} },
      _emptyVAO: {}
    })
    backend._triCount = () => 3
    backend._ensureDepthBuffer = () => {}
    backend._bindInputs = () => {}
    backend._bindUniforms = () => {}
    backend._setBlendRaw = () => {}
    backend._executeTriangles(
      { id: 'mesh', program: 'prog', outputs: { color: 'out' }, inputs: {}, blend: false, ...pass },
      { wrapper: { effect: {}, drawWrapper: {} } },
      {}
    )
    return calls
  }

  const culledNone = run({ cullMode: 'none' })
  assert.ok(culledNone.some(([fn, cap]) => fn === 'disable' && cap === GL.CULL_FACE), 'cullMode none disables CULL_FACE')
  assert.ok(!culledNone.some(([fn]) => fn === 'cullFace'), 'cullMode none selects no cull face')
  assert.ok(culledNone.some(([fn, bits]) => fn === 'clear' && bits === GL.DEPTH_BUFFER_BIT), 'a clearing pass clears depth')

  const culledFront = run({ cullMode: 'front' })
  assert.ok(culledFront.some(([fn, cap]) => fn === 'enable' && cap === GL.CULL_FACE), 'cullMode front enables CULL_FACE')
  assert.ok(culledFront.some(([fn, mode]) => fn === 'cullFace' && mode === GL.FRONT), 'cullMode front culls front faces')

  const culledBack = run({ cullMode: 'back' })
  assert.ok(culledBack.some(([fn, mode]) => fn === 'cullFace' && mode === GL.BACK), 'cullMode back culls back faces')

  const defaultCull = run({})
  assert.ok(defaultCull.some(([fn, mode]) => fn === 'cullFace' && mode === GL.BACK), 'a pass with no cullMode culls back faces')

  const noClear = run({ clear: false })
  assert.ok(!noClear.some(([fn]) => fn === 'clear'), 'clear:false keeps the depth of the earlier batched draws')
})
