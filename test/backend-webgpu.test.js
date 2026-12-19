import assert from 'node:assert/strict'
import test from 'node:test'

import { BabylonBackend } from '../src/runtime/babylonBackend.js'
import { Constants } from '@babylonjs/core'

function makeFakeEngine ({ withDevice = true, withGlslangOptions = true } = {}) {
  const alphaCalls = []
  const engine = {
    createRawTexture () {
      return { getEngine: () => engine }
    },
    setAlphaMode (mode) { alphaCalls.push(mode) },
    alphaState: {
      setAlphaBlendFunctionParameters (...args) { alphaCalls.push(['blendFunc', ...args]) },
      setAlphaEquationParameters (...args) { alphaCalls.push(['equation', ...args]) }
    }
  }
  if (withDevice) engine._device = { limits: { maxColorAttachments: 8, maxTextureDimension2D: 16384, maxColorAttachmentBytesPerSample: 32 } }
  if (withGlslangOptions) engine._glslangOptions = { glslang: {} }
  return { engine, alphaCalls }
}

function makeBackend (engine) {
  const backend = Object.create(BabylonBackend.prototype)
  backend.engine = engine
  backend.textures = new Map()
  backend.capabilities = {
    isMobile: false,
    floatBlend: true,
    floatLinear: false,
    colorBufferFloat: true,
    maxDrawBuffers: 8,
    maxTextureSize: 4096,
    maxStateSize: 2048
  }
  backend._buildCopyWrapper = () => ({})
  backend._whenReady = async () => {}
  return backend
}

test('init reads WebGPU capabilities from adapter limits when no raw GL context exists', async () => {
  const { engine } = makeFakeEngine()
  const backend = makeBackend(engine)

  await backend.init()

  assert.equal(backend.gl, null)
  assert.equal(backend.capabilities.maxDrawBuffers, 8)
  assert.equal(backend.capabilities.maxTextureSize, 16384)
  assert.equal(backend.capabilities.maxColorBytesPerSample, 32)
})

test('init refuses a WebGPU engine created without same-origin GLSL compiler options', async () => {
  const { engine } = makeFakeEngine({ withGlslangOptions: false })
  const backend = makeBackend(engine)

  await assert.rejects(() => backend.init(), /glslangOptions/)
})

test('init refuses an engine with neither a raw GL context nor a WebGPU device', async () => {
  const { engine } = makeFakeEngine({ withDevice: false })
  const backend = makeBackend(engine)

  await assert.rejects(() => backend.init(), /WebGPU device/)
})

function makeWebGPUBackend ({ srcSize = [64, 64], dstSize = [64, 64] } = {}) {
  const { engine } = makeFakeEngine()
  const renders = []
  const backend = Object.create(BabylonBackend.prototype)
  backend.engine = engine
  backend.textures = new Map()
  backend._isWebGPU = true
  backend.gl = null
  backend._copyWrapper = { name: 'nm_copy' }
  backend.effectRenderer = { render: (wrapper, target) => renders.push({ wrapper, target }) }
  backend._renderToTextureTarget = () => { throw new Error('raw-FBO path used on a WebGPU engine') }
  backend.textures.set('src', { thin: 'srcThin', rtw: 'srcRtw', width: srcSize[0], height: srcSize[1] })
  backend.textures.set('dst', { thin: 'dstThin', rtw: 'dstRtw', width: dstSize[0], height: dstSize[1] })
  return { backend, renders }
}

test('copyTexture renders through EffectRenderer on a WebGPU engine, never the raw-FBO path', () => {
  const { backend, renders } = makeWebGPUBackend()

  backend.copyTexture('src', 'dst')

  assert.equal(backend._bindPass, null)
  assert.equal(renders.length, 1)
  assert.equal(renders[0].wrapper.name, 'nm_copy')
  assert.equal(renders[0].target, 'dstRtw')
})

test('copyTexture refuses a size-changing copy on a WebGPU engine like the blit path', () => {
  const { backend, renders } = makeWebGPUBackend({ dstSize: [32, 32] })

  assert.throws(() => backend.copyTexture('src', 'dst'), /same-size only/)
  assert.equal(renders.length, 0)
})

test('copyTexture keeps the raw-FBO path when a raw WebGL2 context exists', () => {
  const { engine } = makeFakeEngine()
  const targets = []
  const backend = Object.create(BabylonBackend.prototype)
  backend.engine = engine
  backend.textures = new Map()
  backend.gl = {}
  backend._copyWrapper = { name: 'nm_copy' }
  backend._renderToTextureTarget = (dst) => targets.push(dst)
  backend.textures.set('src', { thin: 'srcThin', rtw: 'srcRtw', width: 64, height: 64 })
  backend.textures.set('dst', { thin: 'dstThin', rtw: 'dstRtw', width: 64, height: 64 })

  backend.copyTexture('src', 'dst')

  assert.equal(backend._bindPass, null)
  assert.deepEqual(targets, [
    { thin: 'dstThin', rtw: 'dstRtw', width: 64, height: 64 }
  ])
})

test('blend factors and equations resolve without a raw GL context', () => {
  const { engine, alphaCalls } = makeFakeEngine()
  const backend = makeBackend(engine)

  backend._setBlend(['one', 'zero'])
  assert.deepEqual(alphaCalls, [
    Constants.ALPHA_ONEONE,
    ['blendFunc', 1, 0, 1, 0],
    ['equation', 0x8006, 0x8006]
  ])

  alphaCalls.length = 0
  backend._setBlend(true)
  assert.deepEqual(alphaCalls, [
    Constants.ALPHA_ONEONE,
    ['blendFunc', 1, 1, 1, 1],
    ['equation', 0x8006, 0x8006]
  ])

  alphaCalls.length = 0
  backend._setBlend(false)
  assert.deepEqual(alphaCalls, [Constants.ALPHA_DISABLE])
})

test('readPixels expands WebGPU single-channel R8 readback to RGBA', async () => {
  const { engine } = makeFakeEngine()
  engine._readTexturePixels = async () => new Uint8Array([0, 64, 128, 255])
  const backend = makeBackend(engine)
  backend.gl = null
  backend._isWebGPU = true
  backend.textures.set('mask', { internal: 'maskTex', width: 2, height: 2, format: 'r8' })

  const { width, height, data } = await backend.readPixels('mask')

  assert.deepEqual({ width, height }, { width: 2, height: 2 })
  assert.deepEqual([...data], [
    0, 0, 0, 255,
    64, 64, 64, 255,
    128, 128, 128, 255,
    255, 255, 255, 255
  ])
})

test('readPixels quantizes WebGPU single-channel float readback to RGBA', async () => {
  for (const format of ['r16f', 'r32f']) {
    const { engine } = makeFakeEngine()
    engine._readTexturePixels = async () => new Float32Array([0, 0.25, 0.5, 1])
    const backend = makeBackend(engine)
    backend.gl = null
    backend._isWebGPU = true
    backend.textures.set('mask', { internal: 'maskTex', width: 2, height: 2, format })

    const { data } = await backend.readPixels('mask')

    assert.deepEqual([...data], [
      0, 0, 0, 255,
      64, 64, 64, 255,
      128, 128, 128, 255,
      255, 255, 255, 255
    ])
  }
})
