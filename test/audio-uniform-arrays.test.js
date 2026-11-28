import assert from 'node:assert/strict'
import test from 'node:test'

import { ThinEngine } from '@babylonjs/core/Engines/thinEngine.pure.js'
import { WebGLPipelineContext } from '@babylonjs/core/Engines/WebGL/webGLPipelineContext.js'

import * as backendModule from '../src/runtime/babylonBackend.js'
import { EXTERNAL_FIXTURES } from '../parity/render-candidate.mjs'
import { bootEngine } from '../vendor/engine.mjs'

const { BabylonBackend } = backendModule

function makeRecordingEffect (uniformNames) {
  const calls = []
  const locations = {}
  for (const name of uniformNames) locations[name] = { uniformName: name }

  const gl = {
    uniform1f (loc, value) {
      calls.push({ fn: 'uniform1f', name: loc.uniformName, value })
    },
    uniform1fv (loc, array) {
      calls.push({ fn: 'uniform1fv', name: loc.uniformName, values: Float32Array.from(array) })
    }
  }

  const fakeEngine = {
    _gl: gl,
    setFloat: ThinEngine.prototype.setFloat,
    setArray: ThinEngine.prototype.setArray
  }

  const ctx = new WebGLPipelineContext()
  ctx.engine = fakeEngine
  ctx._uniforms = locations

  const effect = {
    setFloat (name, value) {
      ctx.setFloat(name, value)
      return this
    },
    setArray (name, array) {
      ctx.setArray(name, array)
      return this
    }
  }

  return { effect, calls }
}

test('parseUniforms records declared array lengths alongside base types', () => {
  assert.equal(typeof backendModule.parseUniforms, 'function', 'parseUniforms must be exported')
  const parsed = backendModule.parseUniforms(`
    uniform vec2 resolution;
    uniform float gain;
    uniform float audioWaveform[128];
    uniform highp float audioSpectrum[128];
    uniform sampler2D inputTex;
  `)

  assert.equal(parsed.uniformTypes.resolution, 'vec2')
  assert.equal(parsed.uniformTypes.gain, 'float')
  assert.equal(parsed.uniformTypes.audioWaveform, 'float')
  assert.equal(parsed.uniformTypes.audioSpectrum, 'float')
  assert.equal(parsed.uniformArraySizes.audioWaveform, 128)
  assert.equal(parsed.uniformArraySizes.audioSpectrum, 128)
  assert.equal(parsed.uniformArraySizes.gain, undefined)
  assert.deepEqual(parsed.samplerNames, ['inputTex'])
})

test('_setUniform uploads all 128 Float32Array values per frame with one uniform1fv call', () => {
  const backend = Object.create(BabylonBackend.prototype)
  const { effect, calls } = makeRecordingEffect(['audioWaveform'])
  const values = new Float32Array(128)
  for (let i = 0; i < 128; i++) values[i] = (i + 1) / 128

  backend._setUniform(effect, 'audioWaveform', 'float', values, 128)
  assert.equal(calls.length, 1, 'frame 1 must issue one GL uniform call')
  assert.equal(calls[0].fn, 'uniform1fv')
  assert.equal(calls[0].values.length, 128)
  assert.deepEqual(Array.from(calls[0].values), Array.from(values))

  calls.length = 0
  for (let i = 0; i < 128; i++) values[i] = (128 - i) / 128
  backend._setUniform(effect, 'audioWaveform', 'float', values, 128)
  assert.equal(calls.length, 1, 'frame 2 must re-upload mutated Float32Array')
  assert.equal(calls[0].fn, 'uniform1fv')
  assert.equal(calls[0].values.length, 128)
  assert.deepEqual(Array.from(calls[0].values), Array.from(values))
})

test('_setUniform and _bindUniforms upload all 128 Float32Array audio values on every frame via one uniform1fv call', async () => {
  assert.equal(typeof backendModule.parseUniforms, 'function', 'parseUniforms must be exported')
  const { Pipeline } = await bootEngine()
  const { AudioState } = await import('../vendor/noisemaker/noisemaker-shaders-core.esm.js')
  const backend = Object.create(BabylonBackend.prototype)

  const audio = new AudioState()
  for (let i = 0; i < 128; i++) {
    audio.waveform[i] = 0.5 + 0.4 * Math.sin((i / 128) * Math.PI * 4)
    audio.spectrum[i] = 0.9 - 0.8 * (i / 127)
  }

  const pipeline = new Pipeline({ passes: [], textures: new Map(), allocations: new Map(), surfaces: new Map() }, backend)
  pipeline.width = 256
  pipeline.height = 256
  pipeline.setAudioState(audio)

  const parsed = backendModule.parseUniforms(`
    uniform float audioWaveform[128];
    uniform float audioSpectrum[128];
    uniform float gain;
  `)
  const prog = {
    uniformTypes: parsed.uniformTypes,
    uniformArraySizes: parsed.uniformArraySizes
  }

  const { effect, calls } = makeRecordingEffect(['audioWaveform', 'audioSpectrum', 'gain'])

  // Frame 1
  pipeline.updateGlobalUniforms(0.25)
  backend._bindUniforms({ uniforms: { gain: 1.5 } }, prog, effect, { globalUniforms: pipeline.globalUniforms })

  const f1Wave = calls.filter(c => c.name === 'audioWaveform')
  const f1Spec = calls.filter(c => c.name === 'audioSpectrum')
  const f1Gain = calls.filter(c => c.name === 'gain')
  assert.equal(f1Wave.length, 1, 'frame 1 must issue exactly one upload for audioWaveform')
  assert.equal(f1Wave[0].fn, 'uniform1fv')
  assert.equal(f1Wave[0].values.length, 128)
  assert.deepEqual(Array.from(f1Wave[0].values), Array.from(audio.waveform))
  assert.equal(f1Spec.length, 1, 'frame 1 must issue exactly one upload for audioSpectrum')
  assert.equal(f1Spec[0].fn, 'uniform1fv')
  assert.equal(f1Spec[0].values.length, 128)
  assert.deepEqual(Array.from(f1Spec[0].values), Array.from(audio.spectrum))
  assert.deepEqual(f1Gain, [{ fn: 'uniform1f', name: 'gain', value: 1.5 }])

  // Frame 2: mutate the SAME Float32Array instances in place and rebind
  calls.length = 0
  for (let i = 0; i < 128; i++) {
    audio.waveform[i] = 0.25 + 0.2 * Math.cos((i / 128) * Math.PI * 2)
    audio.spectrum[i] = 0.1 + 0.8 * (i / 127)
  }
  pipeline.updateGlobalUniforms(0.5)
  backend._bindUniforms({ uniforms: { gain: 1.5 } }, prog, effect, { globalUniforms: pipeline.globalUniforms })

  const f2Wave = calls.filter(c => c.name === 'audioWaveform')
  const f2Spec = calls.filter(c => c.name === 'audioSpectrum')
  assert.equal(f2Wave.length, 1, 'frame 2 must re-upload mutated Float32Array for audioWaveform')
  assert.equal(f2Wave[0].fn, 'uniform1fv')
  assert.equal(f2Wave[0].values.length, 128)
  assert.deepEqual(Array.from(f2Wave[0].values), Array.from(audio.waveform))
  assert.equal(f2Spec.length, 1, 'frame 2 must re-upload mutated Float32Array for audioSpectrum')
  assert.equal(f2Spec[0].fn, 'uniform1fv')
  assert.equal(f2Spec[0].values.length, 128)
  assert.deepEqual(Array.from(f2Spec[0].values), Array.from(audio.spectrum))
})

test('EXTERNAL_FIXTURES supplies non-silent deterministic audio for scope and spectrum', () => {
  for (const name of ['scope', 'spectrum']) {
    const fx = EXTERNAL_FIXTURES[name]
    assert.ok(fx && fx.audio, `${name} must declare an audio fixture`)
    assert.equal(fx.audio.waveform.length, 128)
    assert.equal(fx.audio.spectrum.length, 128)
    const waveMin = Math.min(...fx.audio.waveform)
    const waveMax = Math.max(...fx.audio.waveform)
    const specMax = Math.max(...fx.audio.spectrum)
    assert.ok(waveMax - waveMin > 0.2, `${name} waveform must vary across samples`)
    assert.ok(specMax > 0.5, `${name} spectrum must be non-silent`)
  }
})
