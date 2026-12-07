import assert from 'node:assert/strict'
import test from 'node:test'
import { BabylonBackend } from '../src/runtime/babylonBackend.js'

function makeMockBackend () {
  const backend = Object.create(BabylonBackend.prototype)
  backend.textures = new Map()
  backend.programs = new Map()
  backend.uniformBuffers = new Map()
  return backend
}

function makeMockEffect () {
  const calls = []
  return {
    calls,
    setFloat (n, v) { calls.push(['setFloat', n, v]) },
    setFloat2 (n, a, b) { calls.push(['setFloat2', n, a, b]) },
    setFloat3 (n, a, b, c) { calls.push(['setFloat3', n, a, b, c]) },
    setFloat4 (n, a, b, c, d) { calls.push(['setFloat4', n, a, b, c, d]) },
    setInt (n, v) { calls.push(['setInt', n, v]) },
    setInt2 (n, a, b) { calls.push(['setInt2', n, a, b]) },
    setInt3 (n, a, b, c) { calls.push(['setInt3', n, a, b, c]) },
    setInt4 (n, a, b, c, d) { calls.push(['setInt4', n, a, b, c, d]) },
    setUInt (n, v) { calls.push(['setUInt', n, v]) },
    setBool (n, v) { calls.push(['setBool', n, v]) },
    setArray (n, v) { calls.push(['setArray', n, v]) },
  }
}

test('BabylonBackend._setUniform rounds int/ivec/uint uniforms via Math.round without draw-time throws and passes float -0 through', () => {
  const backend = makeMockBackend()
  const effect = makeMockEffect()

  backend._setUniform(effect, 'seed', 'int', 2.5)
  backend._setUniform(effect, 'negTie', 'int', -2.5)
  backend._setUniform(effect, 'negZero', 'int', -0.4)
  backend._setUniform(effect, 'maxInt', 'int', 16777215)
  backend._setUniform(effect, 'minInt', 'int', -16777215)
  backend._setUniform(effect, 'largeFrame', 'int', 16777216)
  backend._setUniform(effect, 'grid', 'ivec2', [-2.5, 2.5])
  backend._setUniform(effect, 'mask', 'uint', 4.5)
  backend._setUniform(effect, 'legacyTrunc', 'int', 2.9, true)
  backend._setUniform(effect, 'gain', 'float', -0)
  backend._setUniform(effect, 'pair', 'vec2', [-0, 1.5])

  assert.deepEqual(effect.calls, [
    ['setInt', 'seed', 3],
    ['setInt', 'negTie', -2],
    ['setInt', 'negZero', 0],
    ['setInt', 'maxInt', 16777215],
    ['setInt', 'minInt', -16777215],
    ['setInt', 'largeFrame', 16777216],
    ['setInt2', 'grid', -2, 3],
    ['setUInt', 'mask', 5],
    ['setInt', 'legacyTrunc', 2],
    ['setFloat', 'gain', -0],
    ['setFloat2', 'pair', -0, 1.5],
  ])
  assert.equal(Object.is(effect.calls[2][2], 0), true)
  assert.equal(Object.is(effect.calls[9][2], -0), true)
  assert.equal(Object.is(effect.calls[10][2], -0), true)
})

test('BabylonBackend._bindUniforms derives legacy 1.x int truncation from state.graph.shaders with legacyRound exception', () => {
  const backend = makeMockBackend()
  const prog = {
    uniformTypes: { seed: 'int', mode: 'int', frame: 'int' },
  }
  const pass = {
    uniforms: { seed: 2.9, mode: 2.9 },
    uniformSpecs: {
      seed: { type: 'int' },
      mode: { type: 'int', legacyRound: true },
    },
  }

  // 2.x graph (no shaders pragma): Math.round for all int uniforms
  const effect2x = makeMockEffect()
  backend._bindUniforms(pass, prog, effect2x, {
    graph: {},
    globalUniforms: { frame: 16777220 },
  })
  assert.deepEqual(effect2x.calls, [
    ['setInt', 'seed', 3],
    ['setInt', 'mode', 3],
    ['setInt', 'frame', 16777220],
  ])

  // Legacy 1.x graph (graph.shaders set): ToInt32 truncation except legacyRound
  const effect1x = makeMockEffect()
  backend._bindUniforms(pass, prog, effect1x, {
    graph: { shaders: '1.0' },
    globalUniforms: { frame: 4.9 },
  })
  assert.deepEqual(effect1x.calls, [
    ['setInt', 'seed', 2],
    ['setInt', 'mode', 3],
    ['setInt', 'frame', 4],
  ])
})

test('BabylonBackend._packUniformsWithLayout packs int/i32, uint/u32, and float slots without draw-time throws', () => {
  const backend = makeMockBackend()
  const layout = backend._normalizeLayout({
    count: { slot: 0, components: 'x', type: 'int' },
    negTie: { slot: 0, components: 'y', type: 'i32' },
    flags: { slot: 0, components: 'z', type: 'uint' },
    gain: { slot: 0, components: 'w', type: 'float' },
    pair: { slot: 1, components: 'xy', type: 'int' },
  })
  const bytes = backend._packUniformsWithLayout(
    { count: 2.5, negTie: -2.5, flags: 7.5, gain: -0, pair: [-0.4, 3.5] },
    layout,
  )
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  assert.equal(view.getInt32(0, true), 3)
  assert.equal(view.getInt32(4, true), -2)
  assert.equal(view.getUint32(8, true), 8)
  assert.equal(Object.is(view.getFloat32(12, true), -0), true)
  assert.equal(view.getInt32(16, true), 0)
  assert.equal(view.getInt32(20, true), 4)

  const large = backend._packUniformsWithLayout({ count: 16777216 }, layout)
  assert.equal(new DataView(large.buffer, large.byteOffset, large.byteLength).getInt32(0, true), 16777216)
})
