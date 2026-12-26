import assert from 'node:assert/strict'
import test from 'node:test'

import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js'

import { BabylonBackend } from '../src/runtime/babylonBackend.js'
import { BabylonFrameExportAdapter } from '../src/runtime/babylonFrameExport.js'
import { CAMERA_FIELD_RANGES, NoisemakerRenderer, reconstructGraph } from '../src/runtime/renderer.js'

const DESCRIPTOR = Object.freeze({
  width: 4,
  height: 3,
  format: 'rgba8unorm',
  colorSpace: 'srgb',
  alphaMode: 'straight',
  fps: 60
})

class FakeWebGL2 {
  constructor () {
    Object.assign(this, {
      TEXTURE_2D: 0x0de1,
      TEXTURE0: 0x84c0,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      NEAREST: 0x2600,
      CLAMP_TO_EDGE: 0x812f,
      RGBA8: 0x8058,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      FRAMEBUFFER: 0x8d40,
      COLOR_ATTACHMENT0: 0x8ce0,
      FRAMEBUFFER_COMPLETE: 0x8cd5,
      PIXEL_PACK_BUFFER: 0x88eb,
      STREAM_READ: 0x88e1,
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      TRIANGLES: 0x0004,
      BLEND: 0x0be2,
      DEPTH_TEST: 0x0b71,
      SCISSOR_TEST: 0x0c11,
      CULL_FACE: 0x0b44,
      SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
      TIMEOUT_EXPIRED: 0x911b,
      CONDITION_SATISFIED: 0x911c,
      WAIT_FAILED: 0x911d,
      ALREADY_SIGNALED: 0x911a
    })
    this.calls = []
    this.shaderSources = []
    this.waitStatus = this.TIMEOUT_EXPIRED
    this._nextId = 1
  }

  _object (kind) { return { kind, id: this._nextId++ } }
  _call (name, ...args) { this.calls.push([name, ...args]) }
  createTexture () { this._call('createTexture'); return this._object('texture') }
  bindTexture (...args) { this._call('bindTexture', ...args) }
  texImage2D (...args) { this._call('texImage2D', ...args) }
  texParameteri (...args) { this._call('texParameteri', ...args) }
  deleteTexture (...args) { this._call('deleteTexture', ...args) }
  createFramebuffer () { this._call('createFramebuffer'); return this._object('framebuffer') }
  bindFramebuffer (...args) { this._call('bindFramebuffer', ...args) }
  framebufferTexture2D (...args) { this._call('framebufferTexture2D', ...args) }
  checkFramebufferStatus (...args) { this._call('checkFramebufferStatus', ...args); return this.FRAMEBUFFER_COMPLETE }
  deleteFramebuffer (...args) { this._call('deleteFramebuffer', ...args) }
  createBuffer () { this._call('createBuffer'); return this._object('buffer') }
  bindBuffer (...args) { this._call('bindBuffer', ...args) }
  bufferData (...args) { this._call('bufferData', ...args) }
  deleteBuffer (...args) { this._call('deleteBuffer', ...args) }
  createShader (type) { this._call('createShader', type); return this._object('shader') }
  shaderSource (shader, source) { this._call('shaderSource', shader, source); this.shaderSources.push(source) }
  compileShader (...args) { this._call('compileShader', ...args) }
  getShaderParameter (...args) { this._call('getShaderParameter', ...args); return true }
  getShaderInfoLog () { return '' }
  deleteShader (...args) { this._call('deleteShader', ...args) }
  createProgram () { this._call('createProgram'); return this._object('program') }
  attachShader (...args) { this._call('attachShader', ...args) }
  linkProgram (...args) { this._call('linkProgram', ...args) }
  getProgramParameter (...args) { this._call('getProgramParameter', ...args); return true }
  getProgramInfoLog () { return '' }
  getUniformLocation (_program, name) { return { name } }
  deleteProgram (...args) { this._call('deleteProgram', ...args) }
  viewport (...args) { this._call('viewport', ...args) }
  disable (...args) { this._call('disable', ...args) }
  activeTexture (...args) { this._call('activeTexture', ...args) }
  useProgram (...args) { this._call('useProgram', ...args) }
  uniform1i (...args) { this._call('uniform1i', ...args) }
  bindVertexArray (...args) { this._call('bindVertexArray', ...args) }
  drawArrays (...args) { this._call('drawArrays', ...args) }
  readPixels (...args) { this._call('readPixels', ...args) }
  fenceSync (...args) { this._call('fenceSync', ...args); return this._object('fence') }
  flush (...args) { this._call('flush', ...args) }
  clientWaitSync (...args) { this._call('clientWaitSync', ...args); return this.waitStatus }
  deleteSync (...args) { this._call('deleteSync', ...args) }
  getBufferSubData (_target, _offset, destination) {
    this._call('getBufferSubData', _target, _offset, destination)
    for (let i = 0; i < destination.length; i++) destination[i] = (i * 17) & 0xff
  }
}

function makeBackend (descriptor = DESCRIPTOR) {
  const gl = new FakeWebGL2()
  const backend = Object.create(BabylonBackend.prototype)
  backend.gl = gl
  backend.engine = { wipeCaches: () => gl._call('wipeCaches') }
  backend._emptyVAO = { kind: 'empty-vao' }
  backend.textures = new Map([
    ['source', {
      internal: { _hardwareTexture: { underlyingResource: { kind: 'source-texture' } } },
      width: descriptor.width,
      height: descriptor.height
    }]
  ])
  return { gl, backend }
}

class FakeObservable {
  constructor () { this.observers = new Set() }
  add (callback) { this.observers.add(callback); return callback }
  remove (callback) { this.observers.delete(callback) }
  notify () { for (const callback of [...this.observers]) callback() }
}

test('renderer forwards load options into the Pipeline constructor', async () => {
  const seen = []
  class OptionPipeline {
    constructor (_graph, _backend, options) { seen.push({ ...options }) }
    async init () {}
    dispose () {}
  }
  const renderer = new NoisemakerRenderer(new NullEngine(), { Pipeline: OptionPipeline })
  try {
    await renderer.loadGraph({ textures: {} }, { size: 32, texturePooling: true })
    assert.deepEqual(seen, [{ size: 32, texturePooling: true }])
  } finally {
    renderer.dispose()
  }
})

test('renderer preserves the authored gamut through reconstruction and the pipeline program', async () => {
  const fat = {
    id: 'gamutGraph',
    source: 'search synth\nrender(o0)',
    renderSurface: 'o0',
    passes: [],
    programs: {},
    textures: {},
    gamut: 'p3'
  }
  assert.equal(reconstructGraph(fat).gamut, 'p3')
  assert.equal(reconstructGraph({ ...fat, gamut: undefined }).gamut, undefined)

  const graphs = []
  class GamutPipeline {
    constructor (graph, backend) {
      this.graph = graph
      this.backend = backend
      graphs.push(graph)
    }
    async init () {
      this.backend.gamutOf = () => this.graph?.gamut ?? null
    }
    dispose () {}
  }
  const renderer = new NoisemakerRenderer(new NullEngine(), { Pipeline: GamutPipeline })
  try {
    await renderer.loadGraph(fat)
    assert.equal(graphs.at(-1).gamut, 'p3')
    assert.equal(renderer.pipeline.backend.gamutOf(), 'p3')
  } finally {
    renderer.dispose()
  }
})

test('renderer sink and export APIs require an active pipeline', () => {
  const renderer = new NoisemakerRenderer({}, {})
  const sink = { configure () {}, submit () {}, close () {} }

  assert.throws(() => renderer.addSink(sink), /no active pipeline/i)
  assert.throws(() => renderer.createFrameExportQueue(), /no active pipeline/i)
})

test('renderer delegates sink and export registration to the active pipeline', () => {
  const renderer = new NoisemakerRenderer({}, {})
  const sink = { configure () {}, submit () {}, close () {} }
  const remove = () => {}
  const queue = { poll () {} }
  const options = { slots: 2 }
  const calls = []
  const backend = {
    createFrameExportQueue (received) {
      calls.push(['queue', this, received])
      return queue
    }
  }
  renderer.pipeline = {
    backend,
    addSink (received) {
      calls.push(['sink', this, received])
      return remove
    }
  }

  assert.equal(renderer.addSink(sink), remove)
  assert.equal(renderer.createFrameExportQueue(options), queue)
  assert.deepEqual(calls, [
    ['sink', renderer.pipeline, sink],
    ['queue', backend, options]
  ])
})

test('renderer safely queries output sink deferral through active pipeline', () => {
  const renderer = new NoisemakerRenderer({}, {})
  assert.equal(renderer.shouldDeferRender(), false)

  let deferResult = true
  renderer.pipeline = {
    shouldDeferRender () { return deferResult }
  }

  assert.equal(renderer.shouldDeferRender(), true)
  deferResult = false
  assert.equal(renderer.shouldDeferRender(), false)

  renderer.pipeline = {}
  assert.equal(renderer.shouldDeferRender(), false)
})

test('Pipeline delegates shouldDeferRender across active, deferring, and throwing sinks', async () => {
  const { bootEngine } = await import('../vendor/engine.mjs')
  const { Pipeline } = await bootEngine()

  const backend = {
    capabilities: { floatBlend: true },
    init () {},
    destroy () {}
  }
  const graph = {
    passes: [],
    programs: {},
    textures: new Map(),
    surfaces: new Map()
  }
  const pipeline = new Pipeline(graph, backend)
  assert.equal(pipeline.shouldDeferRender(), false)

  let shouldDefer = false
  const activeSink = {
    configure () {},
    submit () {},
    deferRender () { return shouldDefer },
    close () {}
  }
  const unregisterActive = pipeline.addSink(activeSink)
  assert.equal(pipeline.shouldDeferRender(), false)

  shouldDefer = true
  assert.equal(pipeline.shouldDeferRender(), true)

  const nonDeferringSink = {
    configure () {},
    submit () {},
    close () {}
  }
  const unregisterNonDeferring = pipeline.addSink(nonDeferringSink)
  assert.equal(pipeline.shouldDeferRender(), true)

  unregisterActive()
  assert.equal(pipeline.shouldDeferRender(), false)

  const throwingSink = {
    configure () {},
    submit () {},
    deferRender () { throw new Error('sink deferral exploded') },
    close () {}
  }
  pipeline.addSink(throwingSink)
  assert.equal(pipeline.shouldDeferRender(), false)
  assert.equal(pipeline.sinkManager.stats.get(throwingSink).failed, 1)

  unregisterNonDeferring()
  pipeline.dispose()
  assert.equal(pipeline.shouldDeferRender(), false)
})

test('renderer disposal closes pipeline-owned sinks through Pipeline.dispose', () => {
  const renderer = new NoisemakerRenderer({}, {})
  const calls = []
  renderer.pipeline = { dispose: () => calls.push('pipeline.dispose') }
  renderer.backend = { destroy: () => calls.push('backend.destroy') }

  renderer.dispose()

  assert.deepEqual(calls, ['pipeline.dispose'])
})

test('renderer context loss abandons sinks and restoration replaces the dead pipeline', async () => {
  const lost = new FakeObservable()
  const restored = new FakeObservable()
  const callbacks = []
  const engine = { onContextLostObservable: lost, onContextRestoredObservable: restored }
  const renderer = new NoisemakerRenderer(engine, {
    onContextLost: () => callbacks.push('lost'),
    onContextRestored: () => callbacks.push('restored')
  })
  const deadPipeline = { dispose: options => callbacks.push(['pipeline.dispose', options]) }
  const deadBackend = { destroy: options => callbacks.push(['backend.destroy', options]) }
  const restoredPipeline = { id: 'restored' }
  renderer.pipeline = deadPipeline
  renderer.backend = deadBackend
  renderer.graph = { id: 'dead' }
  renderer._fatGraph = { id: 'fat' }
  renderer._loadGraph = async (_fat, _opts, generation) => {
    callbacks.push(['load', generation])
    renderer.pipeline = restoredPipeline
    renderer.backend = { id: 'restored-backend' }
    return renderer
  }

  lost.notify()
  assert.equal(renderer.pipeline, null)
  assert.equal(renderer.backend, null)
  assert.deepEqual(callbacks.slice(0, 2), [
    ['pipeline.dispose', { backendLost: true }],
    'lost'
  ])

  restored.notify()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(renderer.pipeline, restoredPipeline)
  assert.deepEqual(callbacks.slice(2), [
    ['backend.destroy', { abandonRawResources: true }],
    ['load', 2],
    'restored'
  ])
})

test('renderer restores the latest resized dimensions after context loss', async () => {
  const lost = new FakeObservable()
  const restored = new FakeObservable()
  const engine = new NullEngine()
  let finishRestoration
  const restorationFinished = new Promise(resolve => { finishRestoration = resolve })
  class TrackingPipeline {
    constructor (_graph, backend) { this.backend = backend }
    async init (width, height) { Object.assign(this, { width, height }) }
    resize (width, height) { Object.assign(this, { width, height }) }
    dispose (options = {}) {
      if (!options.backendLost) this.backend?.destroy()
      this.backend = null
    }
  }
  engine.onContextLostObservable = lost
  engine.onContextRestoredObservable = restored
  const renderer = new NoisemakerRenderer(engine, {
    Pipeline: TrackingPipeline,
    onContextRestored: finishRestoration
  })

  try {
    await renderer.loadGraph({ textures: {} }, { size: 64 })
    renderer.resize(128)
    lost.notify()
    restored.notify()
    await restorationFinished

    assert.equal(renderer.size, 128)
    assert.equal(renderer.pipeline.width, 128)
    assert.equal(renderer.pipeline.height, 128)
    assert.equal(renderer.backend.textures.get(renderer._outId).width, 128)
    assert.equal(renderer.backend.textures.get(renderer._outId).height, 128)
  } finally {
    renderer.dispose()
    engine.dispose()
  }
})

test('renderer applies a resize requested during context restoration', async () => {
  const lost = new FakeObservable()
  const restored = new FakeObservable()
  const engine = new NullEngine()
  let pipelineCount = 0
  let beginRestoration
  let releaseRestoration
  let finishRestoration
  const restorationStarted = new Promise(resolve => { beginRestoration = resolve })
  const restorationGate = new Promise(resolve => { releaseRestoration = resolve })
  const restorationFinished = new Promise(resolve => { finishRestoration = resolve })
  class DeferredPipeline {
    constructor (_graph, backend) {
      this.backend = backend
      this.index = ++pipelineCount
    }

    async init (width, height) {
      Object.assign(this, { width, height })
      if (this.index === 2) {
        beginRestoration()
        await restorationGate
      }
    }

    resize (width, height) { Object.assign(this, { width, height }) }
    dispose (options = {}) {
      if (!options.backendLost) this.backend?.destroy()
      this.backend = null
    }
  }
  engine.onContextLostObservable = lost
  engine.onContextRestoredObservable = restored
  const renderer = new NoisemakerRenderer(engine, {
    Pipeline: DeferredPipeline,
    onContextRestored: finishRestoration
  })

  try {
    await renderer.loadGraph({ textures: {} }, { size: 64 })
    lost.notify()
    restored.notify()
    await restorationStarted
    renderer.resize(128)
    releaseRestoration()
    await restorationFinished

    assert.equal(renderer.size, 128)
    assert.equal(renderer.pipeline.width, 128)
    assert.equal(renderer.pipeline.height, 128)
    assert.equal(renderer.backend.textures.get(renderer._outId).width, 128)
    assert.equal(renderer.backend.textures.get(renderer._outId).height, 128)
  } finally {
    renderer.dispose()
    engine.dispose()
  }
})

test('renderer disposal forwards backend-loss state and removes engine observers', () => {
  const lost = new FakeObservable()
  const restored = new FakeObservable()
  const engine = { onContextLostObservable: lost, onContextRestoredObservable: restored }
  const renderer = new NoisemakerRenderer(engine, {})
  const calls = []
  renderer.pipeline = { dispose: options => calls.push(options) }

  renderer.dispose({ backendLost: true })

  assert.deepEqual(calls, [{ backendLost: true }])
  assert.equal(lost.observers.size, 0)
  assert.equal(restored.observers.size, 0)
})

test('renderer disposal during context loss abandons retained managed resources', () => {
  const lost = new FakeObservable()
  const restored = new FakeObservable()
  const calls = []
  const renderer = new NoisemakerRenderer({
    onContextLostObservable: lost,
    onContextRestoredObservable: restored
  }, {})
  renderer.pipeline = { dispose: options => calls.push(['pipeline.dispose', options]) }
  renderer.backend = { destroy: options => calls.push(['backend.destroy', options]) }

  lost.notify()
  renderer.dispose()
  restored.notify()

  assert.deepEqual(calls, [
    ['pipeline.dispose', { backendLost: true }],
    ['backend.destroy', { abandonRawResources: true }]
  ])
  assert.equal(lost.observers.size, 0)
  assert.equal(restored.observers.size, 0)
})

test('renderer retains a stale initializing backend until lost-context cleanup is safe', () => {
  const calls = []
  const renderer = new NoisemakerRenderer({}, {})
  const backend = { destroy: options => calls.push(['backend.destroy', options]) }
  const stalePipeline = {
    backend,
    dispose (options) {
      calls.push(['pipeline.dispose', options])
      this.backend = null
    }
  }
  renderer._isContextLost = true
  renderer._lifecycleGeneration = 2
  renderer._lastBackendInvalidationGeneration = 2

  renderer._disposeStalePipeline(stalePipeline, 1)
  assert.deepEqual(calls, [['pipeline.dispose', { backendLost: true }]])

  renderer.dispose()
  assert.deepEqual(calls, [
    ['pipeline.dispose', { backendLost: true }],
    ['backend.destroy', { abandonRawResources: true }]
  ])
})

test('renderer suppresses a stale initialization failure after lifecycle invalidation', async () => {
  const engine = new NullEngine()
  const calls = []
  let rejectInit
  const initialization = new Promise((resolve, reject) => { rejectInit = reject })
  class DeferredPipeline {
    constructor (_graph, backend) { this.backend = backend }
    init () { return initialization }
    dispose (options) {
      calls.push(['pipeline.dispose', options])
      this.backend.destroy()
      this.backend = null
    }
  }
  const renderer = new NoisemakerRenderer(engine, { Pipeline: DeferredPipeline })

  try {
    const loading = renderer.loadGraph({ textures: {} })
    renderer.dispose()
    rejectInit(new Error('stale initialization failure'))

    assert.equal(await loading, null)
    assert.deepEqual(calls, [['pipeline.dispose', {}]])
  } finally {
    renderer.dispose()
    engine.dispose()
  }
})

test('renderer preserves an initialization failure from the current lifecycle generation', async () => {
  const engine = new NullEngine()
  const calls = []
  class FailingPipeline {
    constructor (_graph, backend) { this.backend = backend }
    async init () { throw new Error('current initialization failure') }
    dispose (options) {
      calls.push(['pipeline.dispose', options])
      this.backend.destroy()
      this.backend = null
    }
  }
  const renderer = new NoisemakerRenderer(engine, { Pipeline: FailingPipeline })

  try {
    await assert.rejects(renderer.loadGraph({ textures: {} }), /current initialization failure/)
    assert.deepEqual(calls, [['pipeline.dispose', {}]])
  } finally {
    renderer.dispose()
    engine.dispose()
  }
})

test('backend abandonment disposes rebuilt managed resources without deleting invalid raw handles', () => {
  const calls = []
  const backend = Object.create(BabylonBackend.prototype)
  backend.gl = {
    deleteBuffer: () => calls.push('deleteBuffer'),
    deleteFramebuffer: () => calls.push('deleteFramebuffer'),
    deleteRenderbuffer: () => calls.push('deleteRenderbuffer'),
    deleteVertexArray: () => calls.push('deleteVertexArray')
  }
  backend.textures = new Map([['texture', {
    thin: { dispose: () => calls.push('thin.dispose') },
    rtw: { dispose: () => calls.push('rtw.dispose') }
  }]])
  backend.programs = new Map([['program', { wrapper: { dispose: () => calls.push('program.dispose') } }]])
  backend.uniformBuffers = new Map([['ubo', { id: 'ubo' }]])
  backend._mrtFbos = new Map([['mrt', { id: 'fbo' }]])
  backend._depthRBs = new Map([['depth', { id: 'rb' }]])
  backend._emptyVAO = { id: 'vao' }
  backend._copyWrapper = { dispose: () => calls.push('copy.dispose') }
  backend._defaultTexture = { dispose: () => calls.push('default.dispose') }
  backend.effectRenderer = { dispose: () => calls.push('renderer.dispose') }

  backend.destroy({ abandonRawResources: true })

  assert.deepEqual(calls, [
    'thin.dispose', 'rtw.dispose', 'program.dispose', 'copy.dispose',
    'default.dispose', 'renderer.dispose'
  ])
  assert.equal(backend.textures.size, 0)
  assert.equal(backend.programs.size, 0)
  assert.equal(backend.uniformBuffers.size, 0)
  assert.equal(backend._mrtFbos.size, 0)
  assert.equal(backend._depthRBs.size, 0)
  assert.equal(backend._emptyVAO, null)
})

test('renderer disposal releases pending exports before pipeline teardown unless lost', () => {
  for (const backendLost of [false, true]) {
    const { backend, gl } = makeBackend()
    const renderer = new NoisemakerRenderer({})
    renderer.backend = backend
    let closedBeforeDispose = false
    renderer.pipeline = { backend, dispose () { closedBeforeDispose = queue.adapter === null } }
    const queue = renderer.createFrameExportQueue({ slots: 2 })
    queue.configure(DESCRIPTOR)
    queue.enqueue('source', 123, () => assert.fail('disposed export'))
    gl.calls.length = 0
    renderer.dispose({ backendLost })
    assert.equal(closedBeforeDispose, true)
    assert.equal(gl.calls.some(([name]) => name === 'deleteBuffer'), !backendLost)
    assert.ok(queue._slots.every(slot => slot.adapterSlot === null && !slot.pending))
    assert.equal(backend._exportQueues.size, 0)
  }
})

test('Babylon frame export uses a bounded non-blocking queue and packed top-down frames', () => {
  const { gl, backend } = makeBackend()
  const queue = backend.createFrameExportQueue({ slots: 2 })
  let completed = null

  queue.configure(DESCRIPTOR)
  assert.equal(queue._slots.length, 2)
  assert.equal(queue.enqueue('source', 123, (frame, timestamp) => { completed = { frame, timestamp } }), true)

  const beginCalls = gl.calls.map(call => call[0])
  assert.ok(beginCalls.indexOf('drawArrays') < beginCalls.indexOf('readPixels'))
  assert.ok(beginCalls.indexOf('readPixels') < beginCalls.indexOf('fenceSync'))
  assert.ok(beginCalls.indexOf('fenceSync') < beginCalls.indexOf('flush'))
  assert.equal(beginCalls.includes('getBufferSubData'), false)
  assert.match(gl.shaderSources.find(source => source.includes('out vec4 fragColor')), /sourceSize\.y\s*-\s*1/)

  queue.poll()
  assert.equal(completed, null)
  gl.waitStatus = gl.ALREADY_SIGNALED
  queue.poll()

  assert.equal(completed.timestamp, 123)
  assert.equal(completed.frame.width, DESCRIPTOR.width)
  assert.equal(completed.frame.height, DESCRIPTOR.height)
  assert.equal(completed.frame.rowStride, DESCRIPTOR.width * 4)
  assert.deepEqual([...completed.frame.data.slice(0, 5)], [0, 17, 34, 51, 68])
  assert.deepEqual(queue.stats, { accepted: 1, dropped: 0, completed: 1, failed: 0 })
  assert.throws(() => backend.createFrameExportQueue({ slots: 1 }), RangeError)
  assert.throws(() => backend.createFrameExportQueue({ slots: 9 }), RangeError)
})

test('Babylon frame export accepts every canonical color-space and alpha-mode descriptor', () => {
  const alphaModes = new Map([
    ['straight', 0],
    ['opaque', 1],
    ['premultiplied', 2]
  ])

  for (const colorSpace of ['srgb', 'display-p3']) {
    for (const [alphaMode, expectedUniform] of alphaModes) {
      const descriptor = {
        width: 3,
        height: 2,
        format: 'rgba8unorm',
        colorSpace,
        alphaMode,
        fps: 23.976
      }
      const { gl, backend } = makeBackend(descriptor)
      const queue = backend.createFrameExportQueue({ slots: 2 })

      queue.configure(descriptor)
      assert.equal(queue._slots[0].adapterSlot.data.length, 24)
      assert.equal(queue._slots[0].adapterSlot.frame.rowStride, 12)
      assert.equal(queue.enqueue('source', 0, () => {}), true)
      const alphaUniform = gl.calls.find(call =>
        call[0] === 'uniform1i' && call[1]?.name === 'u_alphaMode'
      )
      assert.equal(alphaUniform?.[2], expectedUniform)
      queue.close()
    }
  }
})

test('Babylon frame export rejects noncanonical descriptors before allocating GPU resources', () => {
  const invalidDescriptors = [
    null,
    { ...DESCRIPTOR, width: 0 },
    { ...DESCRIPTOR, width: 1.5 },
    { ...DESCRIPTOR, width: Number.MAX_SAFE_INTEGER },
    { ...DESCRIPTOR, height: -1 },
    { ...DESCRIPTOR, height: Infinity },
    { ...DESCRIPTOR, format: 'rgba8' },
    { ...DESCRIPTOR, colorSpace: 'sRGB' },
    { ...DESCRIPTOR, alphaMode: 'premultipliedAlpha' },
    { ...DESCRIPTOR, fps: 0 },
    { ...DESCRIPTOR, fps: Infinity }
  ]

  for (const descriptor of invalidDescriptors) {
    const { gl, backend } = makeBackend()
    const queue = backend.createFrameExportQueue({ slots: 2 })

    assert.throws(() => queue.configure(descriptor))
    assert.equal(gl.calls.some(call => call[0] === 'createTexture'), false)
    assert.equal(gl.calls.some(call => call[0] === 'createShader'), false)
  }
})

test('renderer rebuilds against the fresh device Babylon restores after a WebGPU device loss', async () => {
  // Babylon's WebGPUEngine owns the device-loss contract (webgpuEngine device.lost
  // handler): it notifies onContextLostObservable, re-initializes the engine with a
  // NEW device (this._device = device in initAsync), then notifies
  // onContextRestoredObservable. The renderer must recover against that new device —
  // never the lost one. This test drives that exact sequence.
  const lost = new FakeObservable()
  const restored = new FakeObservable()
  const engine = new NullEngine()
  engine.onContextLostObservable = lost
  engine.onContextRestoredObservable = restored
  const callbacks = []
  let finishRecovery
  const recoveryFinished = new Promise(resolve => { finishRecovery = resolve })
  class TrackingPipeline {
    constructor (_graph, backend) { this.backend = backend; this.rendered = [] }
    async init () {}
    render (time) { this.rendered.push(time) }
    dispose (options) { callbacks.push(['pipeline.dispose', options]) }
  }
  const renderer = new NoisemakerRenderer(engine, {
    Pipeline: TrackingPipeline,
    onContextLost: () => callbacks.push('lost'),
    onContextRestored: () => { callbacks.push('restored'); finishRecovery() }
  })

  try {
    await renderer.loadGraph({ textures: {} }, { size: 64 })
    const deadPipeline = renderer.pipeline
    const deadDevice = engine._device = { lost: new Promise(() => {}) }

    lost.notify() // device.lost resolved: Babylon notifies the loss observable
    const freshDevice = engine._device = { lost: new Promise(() => {}) } // initAsync re-requests the device
    restored.notify() // _restoreEngineAfterContextLost completed: restored observable
    await recoveryFinished

    assert.notEqual(renderer.pipeline, deadPipeline)
    assert.equal(renderer._isContextLost, false)
    assert.equal(renderer.backend.engine._device, freshDevice)
    assert.notEqual(renderer.backend.engine._device, deadDevice)
    assert.deepEqual(callbacks, [
      ['pipeline.dispose', { backendLost: true }],
      'lost',
      'restored'
    ])
    renderer.renderFrame(0.5)
    assert.deepEqual(renderer.pipeline.rendered, [0.5])
  } finally {
    renderer.dispose()
    engine.dispose()
  }
})

test('a repeated WebGPU device-loss notification is handled once', async () => {
  // A repeated device-loss notification must not run the loss handling again:
  // while a loss is already being handled, handling is idempotent.
  const lost = new FakeObservable()
  const restored = new FakeObservable()
  const engine = new NullEngine()
  engine.onContextLostObservable = lost
  engine.onContextRestoredObservable = restored
  const callbacks = []
  const renderer = new NoisemakerRenderer(engine, {
    onContextLost: () => callbacks.push('lost')
  })
  renderer.pipeline = { dispose: (options) => callbacks.push(['pipeline.dispose', options]) }
  renderer.backend = { destroy: (options) => callbacks.push(['backend.destroy', options]) }

  lost.notify()
  lost.notify()
  assert.deepEqual(callbacks, [
    ['pipeline.dispose', { backendLost: true }],
    'lost'
  ])

  renderer.dispose()
  assert.deepEqual(callbacks, [
    ['pipeline.dispose', { backendLost: true }],
    'lost',
    ['backend.destroy', { abandonRawResources: true }]
  ])
  engine.dispose()
})

test('BabylonFrameExportAdapter.createSlot cleans up GPU resources and _slotCount when wipeCaches throws', () => {
  const { gl, backend } = makeBackend()
  const resetErr = new Error('wipeCaches failed')
  backend.engine = {
    wipeCaches () {
      gl._call('wipeCaches')
      throw resetErr
    }
  }
  const queue = backend.createFrameExportQueue({ slots: 2 })
  assert.throws(() => queue.configure(DESCRIPTOR), (err) => err === resetErr)

  const count = (name) => gl.calls.filter(call => call[0] === name).length
  assert.equal(count('deleteTexture'), count('createTexture'))
  assert.equal(count('deleteFramebuffer'), count('createFramebuffer'))
  assert.equal(count('deleteBuffer'), count('createBuffer'))
  assert.equal(count('deleteProgram'), count('createProgram'))
  assert.equal(queue.adapter._slotCount, 0)
  assert.equal(queue.adapter._program, null)
})

test('BabylonFrameExportAdapter.destroySlot finishes deleting remaining resources and program when deleteBuffer throws', () => {
  const { gl, backend } = makeBackend()
  const deleteErr = new Error('deleteBuffer failed')
  const queue = backend.createFrameExportQueue({ slots: 2 })
  queue.configure(DESCRIPTOR)
  const firstSlot = queue._slots[0].adapterSlot
  const lastSlot = queue._slots[1].adapterSlot
  queue.adapter.destroySlot(firstSlot)

  const origDeleteBuffer = gl.deleteBuffer.bind(gl)
  gl.deleteBuffer = (...args) => {
    origDeleteBuffer(...args)
    throw deleteErr
  }

  assert.throws(() => queue.adapter.destroySlot(lastSlot), (err) => err === deleteErr)

  const count = (name) => gl.calls.filter(call => call[0] === name).length
  assert.equal(count('deleteBuffer'), 2)
  assert.equal(count('deleteFramebuffer'), 2)
  assert.equal(count('deleteTexture'), 2)
  assert.equal(count('deleteProgram'), 1)
  assert.equal(queue.adapter._slotCount, 0)
  assert.equal(queue.adapter._program, null)
  assert.equal(lastSlot.registered, false)
  assert.equal(lastSlot.pbo, null)
  assert.equal(lastSlot.framebuffer, null)
  assert.equal(lastSlot.texture, null)
  assert.ok(gl.calls.some(call => call[0] === 'wipeCaches'))
})

test('BabylonFrameExportAdapter compiles and binds a display-p3 resolve program and releases both programs', () => {
  const { gl, backend } = makeBackend()
  const adapter = new BabylonFrameExportAdapter(backend)
  const srgbSlot = adapter.createSlot(0, DESCRIPTOR)
  const p3Descriptor = { ...DESCRIPTOR, colorSpace: 'display-p3' }
  const p3Slot = adapter.createSlot(1, p3Descriptor)

  assert.equal(p3Slot.colorSpace, 'display-p3')
  assert.equal(p3Slot.frame.colorSpace, 'display-p3')
  assert.equal(srgbSlot.colorSpace, 'srgb')
  assert.ok(adapter._displayP3Program)
  assert.ok(adapter._program)
  assert.notEqual(adapter._displayP3Program.handle.id, adapter._program.handle.id)

  const p3Source = gl.shaderSources.find(source => source.includes('NM_SRGB_TO_DISPLAY_P3'))
  assert.ok(p3Source, 'expected a display-p3 resolve shader source')
  assert.match(p3Source, /nmExportDisplayP3Straight/)
  assert.match(p3Source, /nmExportDisplayP3Premultiplied/)
  const srgbSource = gl.shaderSources.find(source => source.includes('u_texture') && !source.includes('NM_SRGB_TO_DISPLAY_P3'))
  assert.ok(srgbSource, 'expected an sRGB resolve shader source')

  const beforeP3 = gl.calls.length
  adapter.begin(p3Slot, 'source')
  const p3Use = gl.calls.slice(beforeP3).filter(call => call[0] === 'useProgram' && call[1])
  assert.equal(p3Use.length, 1)
  assert.equal(p3Use[0][1].id, adapter._displayP3Program.handle.id)
  const clampUniform = gl.calls.find(call =>
    call[0] === 'uniform1i' && call[1]?.name === 'u_clampToSrgb'
  )
  assert.equal(clampUniform?.[2], 1)

  adapter._deleteFence(p3Slot)
  backend.gamutOf = () => 'p3'
  adapter.begin(p3Slot, 'source')
  const gamutUniform = gl.calls.filter(call =>
    call[0] === 'uniform1i' && call[1]?.name === 'u_clampToSrgb'
  ).at(-1)
  assert.equal(gamutUniform?.[2], 0)
  adapter._deleteFence(p3Slot)

  const beforeSrgb = gl.calls.length
  adapter.begin(srgbSlot, 'source')
  const srgbUse = gl.calls.slice(beforeSrgb).filter(call => call[0] === 'useProgram' && call[1])
  assert.equal(srgbUse.length, 1)
  assert.equal(srgbUse[0][1].id, adapter._program.handle.id)
  assert.equal(gl.calls.slice(beforeSrgb).some(call =>
    call[0] === 'uniform1i' && call[1]?.name === 'u_clampToSrgb'
  ), false)

  adapter.destroySlot(srgbSlot)
  adapter.destroySlot(p3Slot)

  const count = name => gl.calls.filter(call => call[0] === name).length
  assert.equal(count('deleteProgram'), 2)
  assert.equal(adapter._program, null)
  assert.equal(adapter._displayP3Program, null)
  assert.equal(adapter._slotCount, 0)
})

test('BabylonFrameExportAdapter.read isolates a throwing PBO unbind and still deletes the fence', () => {
  const { gl, backend } = makeBackend()
  const adapter = new BabylonFrameExportAdapter(backend)
  const slot = adapter.createSlot(0, DESCRIPTOR)
  adapter.begin(slot, 'source')
  gl.waitStatus = gl.ALREADY_SIGNALED
  adapter.poll(slot)

  const unbindErr = new Error('unbind PBO failed')
  const origBindBuffer = gl.bindBuffer.bind(gl)
  gl.bindBuffer = (...args) => {
    if (args[1] === null) throw unbindErr
    origBindBuffer(...args)
  }

  assert.throws(() => adapter.read(slot), error => error === unbindErr)
  assert.equal(slot.fence, null)
  assert.equal(slot.ready, false)
  const calls = gl.calls.map(call => call[0])
  assert.ok(calls.includes('deleteSync'))
  assert.ok(calls.includes('wipeCaches'))
})

test('BabylonFrameExportAdapter.read preserves the primary read failure over a cleanup failure', () => {
  const { gl, backend } = makeBackend()
  const adapter = new BabylonFrameExportAdapter(backend)
  const slot = adapter.createSlot(0, DESCRIPTOR)
  adapter.begin(slot, 'source')
  gl.waitStatus = gl.ALREADY_SIGNALED
  adapter.poll(slot)

  const readErr = new Error('getBufferSubData failed')
  gl.getBufferSubData = () => { throw readErr }
  gl.deleteSync = () => { throw new Error('deleteSync failed') }

  assert.throws(() => adapter.read(slot), error => error === readErr)
  assert.equal(slot.fence, null)
  assert.equal(slot.ready, false)
})

test('BabylonFrameExportAdapter._compileShader deletes the shader handle when compilation throws', () => {
  const { gl, backend } = makeBackend()
  const adapter = new BabylonFrameExportAdapter(backend)
  const sourceErr = new Error('shaderSource boom')
  gl.shaderSource = () => { throw sourceErr }

  assert.throws(() => adapter._compileShader(gl.FRAGMENT_SHADER, 'void main() {}'), error => error === sourceErr)

  const count = name => gl.calls.filter(call => call[0] === name).length
  assert.equal(count('createShader'), 1)
  assert.equal(count('deleteShader'), 1)
})

test('BabylonFrameExportAdapter._compileShader rejects an uncompilable shader and deletes its handle', () => {
  const { gl, backend } = makeBackend()
  const adapter = new BabylonFrameExportAdapter(backend)
  gl.getShaderParameter = () => false

  assert.throws(
    () => adapter._compileShader(gl.FRAGMENT_SHADER, 'void main() {}'),
    /Failed to compile Babylon frame export shader/
  )

  const count = name => gl.calls.filter(call => call[0] === name).length
  assert.equal(count('createShader'), 1)
  assert.equal(count('deleteShader'), 1)
})

test('BabylonFrameExportAdapter._resetState runs every unbind and still wipes caches when an unbind throws', () => {
  const { gl, backend } = makeBackend()
  const adapter = new BabylonFrameExportAdapter(backend)
  const unbindErr = new Error('bindTexture failed')
  gl.bindTexture = () => { throw unbindErr }

  assert.throws(() => adapter._resetState(), error => error === unbindErr)

  const calls = gl.calls
  assert.ok(calls.some(call => call[0] === 'bindBuffer' && call[2] === null))
  assert.ok(calls.some(call => call[0] === 'bindVertexArray' && call[1] === null))
  assert.ok(calls.some(call => call[0] === 'useProgram' && call[1] === null))
  assert.ok(calls.some(call => call[0] === 'bindFramebuffer' && call[2] === null))
  assert.equal(calls.at(-1)[0], 'wipeCaches')
})

test('BabylonFrameExportAdapter.begin and poll preserve the primary GPU error when fence teardown throws', () => {
  const { gl, backend } = makeBackend()
  const adapter = new BabylonFrameExportAdapter(backend)
  const slot = adapter.createSlot(0, DESCRIPTOR)
  const fenceErr = new Error('deleteSync failed')
  gl.deleteSync = () => { throw fenceErr }
  const flushErr = new Error('flush failed')
  gl.flush = () => { throw flushErr }

  assert.throws(() => adapter.begin(slot, 'source'), error => error === flushErr)
  assert.equal(slot.fence, null)
  assert.equal(slot.ready, false)

  const origFlush = gl.flush
  gl.flush = () => {}
  adapter.begin(slot, 'source')
  const waitErr = new Error('clientWaitSync failed')
  gl.clientWaitSync = () => { throw waitErr }
  assert.throws(() => adapter.poll(slot), error => error === waitErr)
  assert.equal(slot.fence, null)
  gl.flush = origFlush
})

test('NoisemakerRenderer.renderCubemap does not allocate or retain a cube texture when disposed during await', async () => {
  let resolveFaces
  const facesPromise = new Promise(resolve => { resolveFaces = resolve })
  let createdCubes = 0
  const engine = {
    createRawCubeTexture () {
      createdCubes++
      return { id: createdCubes, dispose () {} }
    }
  }
  const renderer = new NoisemakerRenderer(engine, {})
  renderer.pipeline = {
    renderCubemap: () => facesPromise,
    dispose () {}
  }

  const pending = renderer.renderCubemap({ size: 4 })
  renderer.dispose()
  resolveFaces(Array.from({ length: 6 }, () => ({ width: 4, height: 4, data: new Uint8Array(64) })))
  const result = await pending

  assert.equal(result, null)
  assert.equal(createdCubes, 0)
  assert.equal(renderer.cubeInternalTexture, null)
})

test('NoisemakerRenderer.renderCubemap does not allocate a cube texture when context is lost during await', async () => {
  let resolveFaces
  const facesPromise = new Promise(resolve => { resolveFaces = resolve })
  let createdCubes = 0
  const lost = new FakeObservable()
  const restored = new FakeObservable()
  const engine = {
    onContextLostObservable: lost,
    onContextRestoredObservable: restored,
    createRawCubeTexture () {
      createdCubes++
      return { id: createdCubes, dispose () {} }
    }
  }
  const renderer = new NoisemakerRenderer(engine, {})
  renderer.pipeline = {
    renderCubemap: () => facesPromise,
    dispose () {}
  }

  const pending = renderer.renderCubemap({ size: 4 })
  lost.notify()
  resolveFaces(Array.from({ length: 6 }, () => ({ width: 4, height: 4, data: new Uint8Array(64) })))
  const result = await pending

  assert.equal(result, null)
  assert.equal(createdCubes, 0)
  assert.equal(renderer.cubeInternalTexture, null)
  renderer.dispose()
})

test('BabylonBackend.destroy({ abandonRawResources: true }) clears _rawFbos without deleting raw framebuffers', () => {
  const { gl, backend } = makeBackend()
  backend._destroyed = false
  backend.programs = new Map()
  backend.uniformBuffers = new Map()
  backend._mrtFbos = new Map()
  backend._depthRBs = new Map()
  const activeGlTex = backend._glTexOf(backend.textures.get('source'))
  const orphanGlTex = { kind: 'orphan-texture' }
  backend._rawFbos = new Map([
    [activeGlTex, { kind: 'fbo-active' }],
    [orphanGlTex, { kind: 'fbo-orphan' }]
  ])

  backend.destroy({ abandonRawResources: true })

  assert.equal(backend._rawFbos.size, 0)
  assert.equal(gl.calls.filter(call => call[0] === 'deleteFramebuffer').length, 0)
})

test('NoisemakerRenderer.loadGraph preserves _fatGraph and _loadOptions on failure so context-loss recovery rebuilds active graph', async () => {
  const lost = new FakeObservable()
  const restored = new FakeObservable()
  const engine = new NullEngine()
  engine.onContextLostObservable = lost
  engine.onContextRestoredObservable = restored

  const goodGraph = { id: 'good', textures: {} }
  const badGraph = { id: 'bad', textures: {} }
  const events = []
  const errors = []
  let finishRestore
  const restoredPromise = new Promise(resolve => { finishRestore = resolve })

  class FailingOnBadPipeline {
    constructor (graph, backend, opts) {
      this.graph = graph
      this.backend = backend
      this.opts = opts
    }
    async init (width, height) {
      this.width = width
      this.height = height
      if (this.graph.id === 'bad') throw new Error('bad graph init failed')
    }
    dispose (options = {}) {
      if (!options.backendLost) this.backend?.destroy?.()
      this.backend = null
    }
  }

  const renderer = new NoisemakerRenderer(engine, {
    Pipeline: FailingOnBadPipeline,
    onContextLost: () => events.push('lost'),
    onContextRestored: () => { events.push('restored'); finishRestore() },
    onError: (err) => errors.push(err)
  })

  try {
    await renderer.loadGraph(goodGraph, { size: 64 })
    const activePipeline = renderer.pipeline

    await assert.rejects(
      () => renderer.loadGraph(badGraph, { size: 128 }),
      /bad graph init failed/
    )
    assert.equal(renderer.pipeline, activePipeline)
    assert.equal(renderer._fatGraph, goodGraph)
    assert.deepEqual(renderer._loadOptions, { size: 64 })

    lost.notify()
    restored.notify()
    await restoredPromise

    assert.ok(renderer.pipeline !== null)
    assert.equal(renderer.pipeline.graph.id, 'good')
    assert.equal(renderer.pipeline.width, 64)
    assert.deepEqual(errors, [])
    assert.deepEqual(events, ['lost', 'restored'])
  } finally {
    renderer.dispose()
    engine.dispose()
  }
})

test('NoisemakerRenderer restores an interrupted initial loadGraph on context restoration', async () => {
  const lost = new FakeObservable()
  const restored = new FakeObservable()
  const engine = new NullEngine()
  engine.onContextLostObservable = lost
  engine.onContextRestoredObservable = restored

  const firstGraph = { id: 'first', textures: {} }
  const errors = []
  let releaseFirstInit
  const firstInitGate = new Promise(resolve => { releaseFirstInit = resolve })
  let initCalls = 0
  let finishRestore
  const restoredPromise = new Promise(resolve => { finishRestore = resolve })

  class DeferredFirstPipeline {
    constructor (graph, backend, opts) {
      this.graph = graph
      this.backend = backend
      this.opts = opts
    }
    async init (width, height) {
      this.width = width
      this.height = height
      initCalls++
      if (initCalls === 1) await firstInitGate
    }
    dispose (options = {}) {
      if (!options.backendLost) this.backend?.destroy?.()
      this.backend = null
    }
  }

  const renderer = new NoisemakerRenderer(engine, {
    Pipeline: DeferredFirstPipeline,
    onContextRestored: () => finishRestore(),
    onError: (err) => errors.push(err)
  })

  try {
    const initialLoad = renderer.loadGraph(firstGraph, { size: 64 })
    lost.notify()
    restored.notify()
    await restoredPromise

    assert.ok(renderer.pipeline !== null)
    assert.equal(renderer.pipeline.graph.id, 'first')
    assert.equal(renderer._fatGraph, firstGraph)
    assert.equal(initCalls, 2)
    assert.deepEqual(errors, [])

    releaseFirstInit()
    const initialResult = await initialLoad
    assert.equal(initialResult, null)
    assert.ok(renderer.pipeline !== null)
    assert.equal(renderer.pipeline.graph.id, 'first')
  } finally {
    renderer.dispose()
    engine.dispose()
  }
})

test('reconstructGraph preserves fat.camera, fat.gamut, and scene markers when defined', () => {
  const camera = {
    source: 'statement',
    fields: {
      pos: [0, 0, 2],
      target: [0, 0, 0],
      up: [0, 1, 0],
      fov: 30,
      height: 2,
      near: 0.1,
      far: 1000
    },
    bound: []
  }
  const fat = {
    id: 'camGraph',
    source: 'search synth\ncamera(pos: [0, 0, 2], fov: 30)\nrender(o0)',
    renderSurface: 'o0',
    passes: [],
    programs: {},
    textures: {},
    camera,
    gamut: 'p3'
  }
  const recon = reconstructGraph(fat)
  assert.deepEqual(recon.camera, camera)
  assert.equal(recon.gamut, 'p3')
  assert.equal('_isScene' in recon, false)
  assert.equal('sceneIR' in recon, false)

  const minimal = reconstructGraph({ ...fat, camera: undefined, gamut: undefined })
  assert.equal('camera' in minimal, false)
  assert.equal('gamut' in minimal, false)

  const sceneRecon = reconstructGraph({ ...fat, _isScene: true, sceneIR: { nodes: [] } })
  assert.equal(sceneRecon._isScene, true)
  assert.deepEqual(sceneRecon.sceneIR, { nodes: [] })
})

test('NoisemakerRenderer rejects scene fat graphs with Babylon.js requires an effect graph.', async () => {
  class StubPipeline {
    async init () {}
    dispose () {}
  }
  const engine = new NullEngine()
  const renderer = new NoisemakerRenderer(engine, { Pipeline: StubPipeline })
  try {
    await assert.rejects(
      () => renderer.loadGraph({ id: 'scene1', textures: {}, _isScene: true }),
      /Babylon\.js requires an effect graph\./
    )
    await assert.rejects(
      () => renderer.loadGraph({ id: 'scene2', textures: {}, sceneIR: { nodes: [] } }),
      /Babylon\.js requires an effect graph\./
    )
  } finally {
    renderer.dispose()
    engine.dispose()
  }
})

test('NoisemakerRenderer commits static and bound program cameras and refuses invalid frames', async () => {
  const { bootEngine } = await import('../vendor/engine.mjs')
  const { exportFatGraph } = await import('../tools/export-fat-graph.mjs')
  const { Pipeline } = await bootEngine()

  const staticFat = await exportFatGraph(`search synth, points, render
gamut p3
camera(pos: [0, 0, 2], fov: 30)
noise().pointsEmit().pointsRender(viewMode: perspective).write(o0)
render(o0)`)

  const boundFat = await exportFatGraph(`search synth, points, render
camera(pos: [osc(), 0, 5], fov: 60)
noise().pointsEmit().pointsRender(viewMode: perspective).write(o0)
render(o0)`)

  const renderedTimes = []
  const cubemapTimes = []
  class CameraTestPipeline extends Pipeline {
    async init (width, height) {
      this.width = width
      this.height = height
      this.surfaces = new Map()
      this.frameReadTextures = new Map()
    }
    render (time) {
      renderedTimes.push({
        time,
        pos: [...this.viewContext.camera.pos],
        fov: this.viewContext.camera.fov
      })
    }
    async renderCubemap ({ time }) {
      cubemapTimes.push({
        time,
        pos: [...this.viewContext.camera.pos],
        fov: this.viewContext.camera.fov
      })
      return Array.from({ length: 6 }, () => ({ width: 4, height: 4, data: new Uint8Array(64) }))
    }
    dispose () {}
  }

  const errors = []
  const engine = new NullEngine()
  engine.createRawCubeTexture = () => ({ isCube: true, width: 4, isReady: true, dispose () {} })
  const renderer = new NoisemakerRenderer(engine, {
    Pipeline: CameraTestPipeline,
    size: 16,
    onError: err => errors.push(err)
  })

  try {
    // 1. Static camera + gamut committed on loadGraph
    await renderer.loadGraph(staticFat)
    assert.deepEqual(renderer.pipeline.graph.camera, staticFat.camera)
    assert.equal(renderer.pipeline.graph.gamut, 'p3')
    assert.deepEqual([...renderer.pipeline.viewContext.camera.pos], [0, 0, 2])
    assert.equal(renderer.pipeline.viewContext.camera.fov, 30)

    // Host write to a literal field stays after initial commit
    renderer.pipeline.viewContext.camera.fov = 45
    renderer.renderFrame(0.25)
    assert.equal(renderer.pipeline.viewContext.camera.fov, 45)
    assert.equal(renderedTimes.at(-1).fov, 45)

    // 2. Bound camera evaluated on load and per frame without mutating fat.camera.fields
    const origOsc = JSON.stringify(boundFat.camera.fields.pos[0])
    await renderer.loadGraph(boundFat)
    assert.equal(JSON.stringify(boundFat.camera.fields.pos[0]), origOsc)
    assert.equal(renderer.pipeline.viewContext.camera.fov, 60)

    const expectedAt24 = renderer.pipeline.resolveUniformValue(boundFat.camera.fields.pos, 0.24, { min: -100, max: 100 })
    const expectedAt26 = renderer.pipeline.resolveUniformValue(boundFat.camera.fields.pos, 0.26, { min: -100, max: 100 })
    assert.notDeepEqual(expectedAt24, expectedAt26)

    renderer.renderFrame(0.24)
    assert.deepEqual([...renderer.pipeline.viewContext.camera.pos], expectedAt24)
    assert.deepEqual(renderedTimes.at(-1).pos, expectedAt24)

    renderer.renderFrame(0.26)
    assert.deepEqual([...renderer.pipeline.viewContext.camera.pos], expectedAt26)
    assert.deepEqual(renderedTimes.at(-1).pos, expectedAt26)
    assert.equal(JSON.stringify(boundFat.camera.fields.pos[0]), origOsc)

    // Host write to a bound field holds for one frame, then binding resumes
    renderer.pipeline.viewContext.camera.pos = [1, 2, 3]
    renderer.renderFrame(0.24)
    assert.deepEqual([...renderer.pipeline.viewContext.camera.pos], [1, 2, 3])
    assert.deepEqual(renderedTimes.at(-1).pos, [1, 2, 3])
    renderer.renderFrame(0.26)
    assert.deepEqual([...renderer.pipeline.viewContext.camera.pos], expectedAt26)
    assert.deepEqual(renderedTimes.at(-1).pos, expectedAt26)

    // renderCubemap evaluates bound camera at opts.time
    await renderer.renderCubemap({ size: 4, time: 0.24 })
    assert.deepEqual(cubemapTimes.at(-1).pos, expectedAt24)

    // 3. Degenerate bound camera at t=0.25 (pos == target [0, 0, 0]) is refused without mutating camera or rendering
    const degenerateFat = await exportFatGraph(`search synth, points, render
camera(pos: [0, 0, osc(min: 0.5, max: 0.5)], target: [0, 0, 0], fov: 42)
noise().pointsEmit().pointsRender(viewMode: perspective).write(o0)
render(o0)`)
    const countBefore = renderedTimes.length
    await renderer.loadGraph(degenerateFat)
    // Refused at load time -> camera stays at default (pos [0,0,5], fov 60) rather than invalid pos==target
    assert.deepEqual([...renderer.pipeline.viewContext.camera.pos], [0, 0, 5])
    assert.equal(renderer.pipeline.viewContext.camera.fov, 60)
    renderer.renderFrame(0.25)
    assert.equal(renderedTimes.length, countBefore)
    assert.equal(errors.length, 1)
    assert.equal(errors[0].code, 'ERR_CAMERA_REFUSED')
    assert.equal(errors[0].time, 0.25)
    assert.match(errors[0].message, /pos must not equal camera\.target/)
    await assert.rejects(
      () => renderer.renderCubemap({ size: 4, time: 0.25 }),
      err => err.code === 'ERR_CAMERA_REFUSED' && err.time === 0.25
    )

    // 4. Camera refused at load time (t=0.5 with saw -> 0.5 -> z=0, pos==target) commits both literal fov and bound pos once valid (t=0.75 -> z=50)
    const transientFat = await exportFatGraph(`search synth, points, render
camera(pos: [0, 0, osc(type: saw)], target: [0, 0, 0], fov: 37)
noise().pointsEmit().pointsRender(viewMode: perspective).write(o0)
render(o0)`)
    renderer._time = 0.5
    await renderer.loadGraph(transientFat)
    assert.deepEqual([...renderer.pipeline.viewContext.camera.pos], [0, 0, 5])
    assert.equal(renderer.pipeline.viewContext.camera.fov, 60)
    // At t=0.75 saw maps to 0.75 -> z=50, now valid; both literal fov (37) and bound pos commit together
    renderer.renderFrame(0.75)
    assert.deepEqual([...renderer.pipeline.viewContext.camera.pos], [0, 0, 50])
    assert.equal(renderer.pipeline.viewContext.camera.fov, 37)

    // 5. Bound midi() and audio() camera fields resolve against pipeline externalState per frame
    const { core: { MidiState, AudioState } } = await bootEngine()
    const extFat = await exportFatGraph(`search synth, points, render
camera(pos: [midi(channel: 1, mode: midiMode.gateVelocity), audio(band: low), 5], fov: 60)
noise().pointsEmit().pointsRender(viewMode: perspective).write(o0)
render(o0)`)
    await renderer.loadGraph(extFat)
    const midi = new MidiState()
    const audio = new AudioState()
    renderer.pipeline.setMidiState(midi)
    renderer.pipeline.setAudioState(audio)
    midi.channels[1].noteOn(60, 127, { time: 0, order: 1 })
    audio.low = 0.75
    renderer.renderFrame(0.25)
    assert.deepEqual([...renderer.pipeline.viewContext.camera.pos], [100, 50, 5])
    audio.low = 0.25
    renderer.renderFrame(0.5)
    assert.deepEqual([...renderer.pipeline.viewContext.camera.pos], [100, -50, 5])
  } finally {
    renderer.dispose()
    engine.dispose()
  }
})

test('CAMERA_FIELD_RANGES matches vendored core.CAMERA_FIELDS ranges exactly', async () => {
  const { bootEngine } = await import('../vendor/engine.mjs')
  const { core } = await bootEngine()
  assert.deepEqual(
    Object.keys(CAMERA_FIELD_RANGES).sort(),
    Object.keys(core.CAMERA_FIELDS).sort()
  )
  for (const [name, spec] of Object.entries(core.CAMERA_FIELDS)) {
    assert.deepEqual([...CAMERA_FIELD_RANGES[name]], [...spec.range], `range mismatch for camera.${name}`)
  }
})
