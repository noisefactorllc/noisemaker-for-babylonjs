import assert from 'node:assert/strict'
import test from 'node:test'

import { BabylonBackend } from '../src/runtime/babylonBackend.js'
import { Constants } from '@babylonjs/core'

function makeBackend ({ gl = null, engine = null } = {}) {
  const backend = Object.create(BabylonBackend.prototype)
  backend.gl = gl
  backend.engine = engine
  backend.textures = new Map()
  backend._packedBuffer = null
  return backend
}

function makeEffect () {
  const calls = []
  const effect = {
    setFloat: (...args) => calls.push(['setFloat', ...args]),
    setFloat2: (...args) => calls.push(['setFloat2', ...args]),
    setFloat3: (...args) => calls.push(['setFloat3', ...args]),
    setFloat4: (...args) => calls.push(['setFloat4', ...args]),
    setArray: (...args) => calls.push(['setArray', ...args]),
    setInt: (...args) => calls.push(['setInt', ...args]),
    setBool: (...args) => calls.push(['setBool', ...args]),
    setMatrix: (...args) => calls.push(['setMatrix', ...args]),
    setMatrix3x3: (...args) => calls.push(['setMatrix3x3', ...args])
  }
  return { effect, calls }
}

test('_resolveAlphaMode maps presets and both factor spellings', () => {
  const backend = makeBackend()

  assert.equal(backend._resolveAlphaMode(false), Constants.ALPHA_DISABLE)
  assert.equal(backend._resolveAlphaMode(true), Constants.ALPHA_ONEONE)
  assert.equal(backend._resolveAlphaMode(['one', 'one']), Constants.ALPHA_ONEONE)
  assert.equal(backend._resolveAlphaMode(['ONE', 'ONE']), Constants.ALPHA_ONEONE)
  assert.equal(backend._resolveAlphaMode(['one', 'one-minus-src-alpha']), Constants.ALPHA_PREMULTIPLIED)
  assert.equal(backend._resolveAlphaMode(['ONE', 'ONE_MINUS_SRC_ALPHA']), Constants.ALPHA_PREMULTIPLIED)
  assert.equal(backend._resolveAlphaMode(['src-alpha', 'one-minus-src-alpha']), Constants.ALPHA_COMBINE)
  assert.equal(backend._resolveAlphaMode(['SRC_ALPHA', 'ONE_MINUS_SRC_ALPHA']), Constants.ALPHA_COMBINE)
  // Custom factor pairs keep a usable preset; _setBlend uploads their raw factors.
  assert.equal(backend._resolveAlphaMode(['one', 'zero']), Constants.ALPHA_ONEONE)
})

test('_packUniformsWithLayout packs byte-offset and slot entries with TypedArray vectors', () => {
  const backend = makeBackend()
  const data = backend._packUniformsWithLayout(
    {
      scale: 2.5,
      count: 7,
      tint: new Float32Array([0.25, 0.5, 0.75, 1]),
      bias: new Float32Array([0.125, 0.25])
    },
    [
      { name: 'scale', offset: 0, type: 'f32' },
      { name: 'count', offset: 4, type: 'i32' },
      { name: 'tint', offset: 16, type: 'f32', components: 4 },
      { name: 'bias', slot: 2, components: 'xy' }
    ]
  )

  // Slot 2 needs three vec4 registers; the byte entries fit inside them.
  assert.equal(data.byteLength, 48)
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  assert.equal(view.getFloat32(0, true), 2.5)
  assert.equal(view.getInt32(4, true), 7)
  assert.deepEqual(
    [view.getFloat32(16, true), view.getFloat32(20, true), view.getFloat32(24, true), view.getFloat32(28, true)],
    [0.25, 0.5, 0.75, 1]
  )
  assert.equal(view.getFloat32(32, true), 0.125)
  assert.equal(view.getFloat32(36, true), 0.25)
})

test('_normalizeLayout preserves byte-offset entries', () => {
  const backend = makeBackend()
  assert.deepEqual(
    backend._normalizeLayout({ scale: { offset: 0, type: 'f32' }, tint: { slot: 1, components: 'xyz' } }),
    [
      { name: 'scale', offset: 0, type: 'f32', size: undefined, components: undefined },
      { name: 'tint', slot: 1, components: 'xyz', type: undefined }
    ]
  )
})

test('_setUniform unpacks TypedArray vector uniforms', () => {
  const backend = makeBackend()
  const { effect, calls } = makeEffect()

  backend._setUniform(effect, 'uVec2', 'vec2', new Float32Array([1, 2]))
  backend._setUniform(effect, 'uVec3', 'vec3', new Float32Array([3, 4, 5]))
  backend._setUniform(effect, 'uVec4', 'vec4', new Float32Array([6, 7, 8, 9]))

  assert.deepEqual(calls, [
    ['setFloat2', 'uVec2', 1, 2],
    ['setFloat3', 'uVec3', 3, 4, 5],
    ['setFloat4', 'uVec4', 6, 7, 8, 9]
  ])
})

function runTriangles (passSpec, state = {}) {
  const calls = []
  const CULL_FACE = 0x0b44
  const DEPTH_BUFFER_BIT = 0x0100
  const gl = {
    CULL_FACE,
    FRONT: 0x0404,
    BACK: 0x0405,
    CCW: 0x0901,
    DEPTH_TEST: 0x0b71,
    LESS: 0x0201,
    DEPTH_BUFFER_BIT,
    COLOR_BUFFER_BIT: 0x4000,
    TRIANGLES: 0x0004,
    BLEND: 0x0be2,
    ONE: 1,
    enable: (cap) => calls.push(['enable', cap]),
    disable: (cap) => calls.push(['disable', cap]),
    frontFace: (mode) => calls.push(['frontFace', mode]),
    cullFace: (mode) => calls.push(['cullFace', mode]),
    depthFunc: (fn) => calls.push(['depthFunc', fn]),
    depthMask: (flag) => calls.push(['depthMask', flag]),
    clearColor: (...args) => calls.push(['clearColor', ...args]),
    clear: (mask) => calls.push(['clear', mask]),
    viewport: (...args) => calls.push(['viewport', ...args]),
    bindVertexArray: (vao) => calls.push(['bindVertexArray', vao]),
    drawArrays: (mode, first, count) => calls.push(['drawArrays', mode, first, count])
  }
  const engine = {
    bindFramebuffer: () => calls.push(['bindFramebuffer']),
    enableEffect: () => calls.push(['enableEffect']),
    unBindFramebuffer: () => calls.push(['unBindFramebuffer']),
    wipeCaches: () => calls.push(['wipeCaches'])
  }
  const backend = makeBackend({ gl, engine })
  backend._isWebGPU = false
  backend._emptyVAO = 'vao'
  backend._resolvePassViewportBox = () => null
  backend._ensureDepthBuffer = () => calls.push(['ensureDepthBuffer'])
  backend._resolveOutputId = (id) => id
  backend._triCount = () => 3
  backend._bindInputs = () => {}
  backend._bindUniforms = () => {}
  backend._setBlendRaw = () => {}
  backend.textures.set('out', { rtw: 'rtw', width: 8, height: 8 })

  backend._executeTriangles(
    { id: 'tri', outputs: { color: 'out' }, blend: false, ...passSpec },
    { wrapper: { effect: {}, drawWrapper: {} } },
    state
  )
  return { calls, CULL_FACE, DEPTH_BUFFER_BIT }
}

test('_executeTriangles honors cullMode none and clear:false on a scene pass', () => {
  const { calls, CULL_FACE, DEPTH_BUFFER_BIT } = runTriangles({ cullMode: 'none', clear: false }, { scenePasses: true })

  assert.ok(!calls.some(([op, arg]) => op === 'enable' && arg === CULL_FACE))
  assert.ok(!calls.some(([op]) => op === 'cullFace'))
  assert.ok(!calls.some(([op, arg]) => op === 'clear' && arg === DEPTH_BUFFER_BIT))
})

test('_executeTriangles selects the front face for cullMode front on a scene pass', () => {
  const { calls, DEPTH_BUFFER_BIT } = runTriangles({ cullMode: 'front', clear: true }, { scenePasses: true })

  assert.ok(calls.some(([op, arg]) => op === 'enable' && arg === 0x0b44))
  assert.ok(calls.some(([op, arg]) => op === 'cullFace' && arg === 0x0404))
  assert.ok(calls.some(([op, arg]) => op === 'clear' && arg === DEPTH_BUFFER_BIT))
})

test('_executeTriangles defaults a scene pass to back-face culling and clears depth', () => {
  const { calls, DEPTH_BUFFER_BIT } = runTriangles({}, { scenePasses: true })

  assert.ok(calls.some(([op, arg]) => op === 'enable' && arg === 0x0b44))
  assert.ok(calls.some(([op, arg]) => op === 'cullFace' && arg === 0x0405))
  assert.ok(calls.some(([op, arg]) => op === 'clear' && arg === DEPTH_BUFFER_BIT))
})

test('_executeTriangles keeps effect passes back-face culled with a depth clear', () => {
  const { calls, DEPTH_BUFFER_BIT } = runTriangles({ cullMode: 'none', clear: false }, {})

  assert.ok(calls.some(([op, arg]) => op === 'enable' && arg === 0x0b44))
  assert.ok(calls.some(([op, arg]) => op === 'cullFace' && arg === 0x0405))
  assert.ok(calls.some(([op, arg]) => op === 'clear' && arg === DEPTH_BUFFER_BIT))
})
