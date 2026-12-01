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

test('blend factors and equations resolve without a raw GL context', () => {
  const { engine, alphaCalls } = makeFakeEngine()
  const backend = makeBackend(engine)

  backend._setBlend(['one', 'zero'])
  assert.deepEqual(alphaCalls, [
    Constants.ALPHA_ONEONE_ONEONE,
    ['blendFunc', 1, 0, 1, 0],
    ['equation', 0x8006, 0x8006]
  ])

  alphaCalls.length = 0
  backend._setBlend(true)
  assert.deepEqual(alphaCalls, [
    Constants.ALPHA_ONEONE_ONEONE,
    ['blendFunc', 1, 1, 1, 1],
    ['equation', 0x8006, 0x8006]
  ])

  alphaCalls.length = 0
  backend._setBlend(false)
  assert.deepEqual(alphaCalls, [Constants.ALPHA_DISABLE])
})
