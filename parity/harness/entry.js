// Babylon parity-harness entry (bundled to an IIFE by render-candidate.mjs).
//
// Runs the UNCHANGED reference `Pipeline` with the new `BabylonBackend` injected, in a real
// headless-Chromium WebGL2 context (NullEngine can't render). Exposes window.nmRunFatGraph,
// which a Playwright driver calls with a fat graph (from tools/export-fat-graph.mjs).

import { Engine } from '@babylonjs/core/Engines/engine.js'
import '@babylonjs/core/Shaders/postprocess.vertex.js' // register EffectRenderer's default vertex
// The fat graph already embeds GLSL, so the runtime only needs `Pipeline` from the vendored
// published engine (vendor/noisemaker — the same artifact noisedeck.app ships). In a browser the
// core ESM evaluates directly (HTMLElement exists); no sibling checkout, nothing in `..`.
import { Pipeline, WebGL2Backend, MidiState, CanvasRenderer, compileGraph } from '../../vendor/noisemaker/noisemaker-shaders-core.esm.js'
import { BabylonBackend } from '../../src/runtime/babylonBackend.js'
import { NoisemakerRenderer, ProgramCameraController, reconstructGraph } from '../../src/runtime/renderer.js'

// The renderer's own reconstruction, so the harness exercises the shipped graph path.
function reconstruct (fat) {
  return reconstructGraph(fat)
}

// ---------------------------------------------------------------------------
// Deterministic external-input fixtures.
//
// The four external-input effects (`media`, `text`, `roll`, `meshLoader`) are host-fed by
// contract: the HOST parses/uploads a deterministic source through the engine's own
// external-input path and the port renders it. The parity harness supplies the same
// deterministic host fixture to BOTH backends (reference WebGL2Backend + BabylonBackend), so
// the real-input branch (not just the no-input fallback) is graded byte-exact:
//
//   media  — a deterministic putImageData canvas uploaded via `backend.updateTextureFromSource`
//            on the compiled pass's `imageTex_step_N` input id (flipY:false — the video-upload
//            path), with `pipeline.setUniform('imageSize', [w, h])` mirroring the UI's
//            `_updateMediaTexture` size reporting.
//   text   — a deterministic putImageData canvas (output-sized, the overlay shader samples
//            textTex in normalized output space) uploaded on `textTex_step_N` with
//            flipY:true — mirroring `_updateTextTexture`.
//   roll   — the engine's own exported `MidiState`: deterministic noteOn events + clockCount,
//            attached via `pipeline.setMidiState(state)`; the engine uploads the resulting
//            noteGrid through `backend.uploadDataTexture` every frame (the real MIDI path,
//            no stub).
//   meshLoader — the engine's own `CanvasRenderer.loadOBJFromString` (its internal parseOBJ +
//            packMeshDataForTextures) against a deterministic OBJ string; requires
//            `backend.uploadMeshData` on both backends.
// ---------------------------------------------------------------------------
function nmPaintFixtureCanvas (width, height, kind) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  const img = ctx.createImageData(width, height)
  const d = img.data
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      if (kind === 'text') {
        // Deterministic glyph-atlas-like overlay: opaque marks on a transparent background
        // (the overlay shader keys on textTex.a).
        const band = (x + y) % 16 < 3
        const block = x >= 8 && x < 24 && y >= 8 && y < 40
        const dot = (x - width / 2) ** 2 + (y - height / 2) ** 2 < 100
        d[i] = 255; d[i + 1] = 255; d[i + 2] = 255
        d[i + 3] = (band || block || dot) ? 255 : 0
      } else {
        // Deterministic media frame: high-frequency, non-symmetric per-channel values so any
        // sampling/orientation mismatch shows as a real diff.
        d[i] = (x * 251 + y * 7) & 255
        d[i + 1] = (y * 241 + x * 13) & 255
        d[i + 2] = (x * y) & 255
        d[i + 3] = 255
      }
    }
  }
  ctx.putImageData(img, 0, 0)
  return canvas
}

async function nmApplyExternalInputs (pipeline, backend, engine, fat, external, renderSize) {
  const applied = {}
  if (external.midi) {
    // The engine's own MidiState (exported by the published bundle): real note events on real
    // channels, deterministic clock. updateNoteGrid() is driven by the engine every render.
    const midi = new MidiState()
    for (const ev of external.midi.notes) {
      midi.channels[ev.ch].noteOn(ev.key, ev.velocity, { time: 0, order: ev.order })
    }
    midi.clockCount = external.midi.clockCount
    pipeline.setMidiState(midi)
    applied.midi = { channels: external.midi.notes.length, clockCount: external.midi.clockCount }
  }
  if (external.media) {
    const pass = fat.passes.find(p => p.effectFunc === 'media' && p.inputs && p.inputs.imageTex)
    if (!pass) throw new Error('external.media: no compiled media pass (imageTex input) in this fat graph')
    const { width, height } = external.media
    const canvas = nmPaintFixtureCanvas(width, height, 'media')
    const res = backend.updateTextureFromSource(pass.inputs.imageTex, canvas, { flipY: false })
    if (!res || res.width === 0) throw new Error('external.media: updateTextureFromSource rejected the fixture canvas')
    pipeline.setUniform('imageSize', [width, height])
    applied.media = { texId: pass.inputs.imageTex, width, height }
  }
  if (external.height) {
    // Height-image fixture (upstream's voxel edge-tie test): the host paints the heightmap's
    // height image (black background, one white full-height rect) and uploads it on the
    // compiled heightmap pass's `heightTex` input — the same host path a read() of an
    // unwritten surface takes.
    const pass = fat.passes.find(p => p.effectFunc === 'heightmap3d' && p.inputs && p.inputs.heightTex)
    if (!pass) throw new Error('external.height: no compiled heightmap3d pass (heightTex input) in this fat graph')
    const texSize = external.height.size
    const canvas = document.createElement('canvas')
    canvas.width = texSize
    canvas.height = texSize
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = 'black'; ctx.fillRect(0, 0, texSize, texSize)
    ctx.fillStyle = 'white'; ctx.fillRect(...external.height.fill)
    const res = backend.updateTextureFromSource(pass.inputs.heightTex, canvas, { flipY: false })
    if (!res || res.width === 0) throw new Error('external.height: updateTextureFromSource rejected the fixture canvas')
    applied.height = { texId: pass.inputs.heightTex, size: texSize, fill: external.height.fill }
  }
  if (external.text) {
    const pass = fat.passes.find(p => p.effectFunc === 'text' && p.inputs && p.inputs.textTex)
    if (!pass) throw new Error('external.text: no compiled text pass (textTex input) in this fat graph')
    // The overlay shader samples textTex in normalized OUTPUT space; the fixture canvas must be
    // output-sized (the UI's _renderTextToCanvas uses the renderer width for both dimensions).
    const width = external.text.width || renderSize || 256
    const height = external.text.height || width
    const canvas = nmPaintFixtureCanvas(width, height, 'text')
    const res = backend.updateTextureFromSource(pass.inputs.textTex, canvas, { flipY: true })
    if (!res || res.width === 0) throw new Error('external.text: updateTextureFromSource rejected the fixture canvas')
    applied.text = { texId: pass.inputs.textTex, width, height }
  }
  if (external.obj) {
    // The engine's own OBJ parse + pack path, against the real host upload contract. Both
    // backends must implement uploadMeshData (webgl2.js reference + BabylonBackend).
    const loader = new CanvasRenderer({}) // canvas-less: both observer setups early-return
    loader._pipeline = pipeline
    const result = await loader.loadOBJFromString(external.obj) // engine default mesh surface: mesh0
    if (!result.success) throw new Error('external.obj: engine loadOBJFromString failed: ' + (result.error || 'unknown'))
    applied.obj = { meshId: 'mesh0', vertexCount: result.vertexCount }
  }
  return applied
}

window.nmRunFatGraph = async function (fat, opts = {}) {
  // size is a number (square frame) or [width, height] (a frame that is not square).
  const [size, sizeH] = Array.isArray(opts.size) ? opts.size : [opts.size || 256, opts.size || 256]
  const time = (opts.time ?? 0.25)
  const frames = opts.frames || 8

  // Fresh canvas per run (a canvas owns one WebGL2 context) so a single page can render many
  // programs in sequence; disposed at the end to free the context for the next program.
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = sizeH
  document.body.appendChild(canvas)

  const engine = new Engine(canvas, false, {
    preserveDrawingBuffer: true,
    premultipliedAlpha: false,
    alpha: false,
    stencil: false,
    antialias: false,
    powerPreference: 'high-performance'
  }, false)

  const backend = new BabylonBackend(engine)
  const graph = reconstruct(fat)
  const pipeline = new Pipeline(graph, backend)
  const programCamera = new ProgramCameraController(pipeline)

  try {
    await pipeline.init(size, sizeH)
    if (opts.tileRegion) pipeline.setTileRegion(opts.tileRegion)
    // Deterministic external-input fixtures: feed the real host-input path (media canvas /
    // glyph canvas / MIDI state / OBJ mesh) when this run requests it. No-op by default.
    let appliedExternal = null
    if (opts.external) {
      appliedExternal = await nmApplyExternalInputs(pipeline, backend, engine, fat, opts.external, size)
    }
    programCamera.commit(graph.camera, time)
    // Test hook (mesh raster parity): upload identical synthetic geometry to the mesh surfaces that
    // meshRender reads (global_mesh0_positions/normals). meshLoader normally fills these host-side
    // from an OBJ (externalMesh); injecting the SAME float geometry the reference gets lets us prove
    // the triangle raster (projection/depth/cull/lighting) is byte-identical. No-op unless requested.
    if (opts.injectMesh) {
      const gl = backend.gl
      const writeTex = (texId, data) => {
        const rec = backend.textures.get(texId)
        if (!rec) return false
        const glTex = rec.internal?._hardwareTexture?.underlyingResource
        gl.bindTexture(gl.TEXTURE_2D, glTex)
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, rec.width, rec.height, gl.RGBA, gl.FLOAT, new Float32Array(data))
        gl.bindTexture(gl.TEXTURE_2D, null)
        return true
      }
      writeTex('global_mesh0_positions', opts.injectMesh.positions)
      writeTex('global_mesh0_normals', opts.injectMesh.normals)
      engine.wipeCaches(true)
    }
    // Pinned time (ts=0): feedback/state surfaces settle (8-frame default). ts>0 ADVANCES time
    // per frame (tt=(t+i*ts)%1) — matches the golden harness's --timestep, used to evolve
    // continuous solvers and agent sims over the EVOLVE map's frames.
    const ts = opts.timestep || 0
    for (let i = 0; i < frames; i++) {
      const frameTime = ts > 0 ? (time + i * ts) % 1 : time
      const refusal = programCamera.preflight(frameTime)
      if (refusal) throw refusal
      pipeline.render(frameTime)
    }

    // Resolve the render surface's current read texture (mirrors Pipeline's present step).
    const name = graph.renderSurface
    const surf = pipeline.surfaces.get(name) || pipeline.surfaces.get(String(name).replace(/^global_/, ''))
    let readId = pipeline.frameReadTextures.get(name)
    if (!readId && surf) readId = surf.read
    if (!readId) throw new Error('nmRunFatGraph: render surface not found: ' + name)

    const px = await backend.readPixels(readId)
    const out = { width: px.width, height: px.height, data: Array.from(px.data), readId, renderSurface: name, external: appliedExternal }

    if (opts.debug) {
      const caps = engine.getCaps ? engine.getCaps() : {}
      const dbg = {
        readId,
        renderSurface: name,
        caps: { blendFloat: caps.blendFloat, colorBufferFloat: caps.colorBufferFloat, textureFloat: caps.textureFloat, textureHalfFloat: caps.textureHalfFloat, textureFloatLinearFiltering: caps.textureFloatLinearFiltering, textureHalfFloatLinearFiltering: caps.textureHalfFloatLinearFiltering },
        surfaces: {},
        textures: [],
        programs: [...backend.programs.keys()]
      }
      for (const [sname, surf] of pipeline.surfaces) dbg.surfaces[sname] = { read: surf.read, write: surf.write }
      for (const [id, rec] of backend.textures) {
        try {
          const p = await backend.readPixels(id)
          let max = 0; let nz = 0
          for (let i = 0; i < p.data.length; i++) { if (p.data[i] > max) max = p.data[i]; if (p.data[i] !== 0) nz++ }
          const ci = ((p.height >> 1) * p.width + (p.width >> 1)) * 4
          dbg.textures.push({ id, w: p.width, h: p.height, max, nzFrac: +(nz / p.data.length).toFixed(3), center: Array.from(p.data.slice(ci, ci + 4)) })
        } catch (e) { dbg.textures.push({ id, error: String(e) }) }
      }
      out.debug = dbg
    }
    return out
  } finally {
    try { pipeline.dispose() } catch { /* noop */ }
    try { engine.dispose() } catch { /* noop */ }
    try { canvas.remove() } catch { /* noop */ }
  }
}

// Exercise the public sink + asynchronous frame-export contract through Babylon's real WebGL2
// context, then compare the queued PBO result with the backend's established synchronous reader.
window.nmRunFrameExport = async function (fat, opts = {}) {
  const size = opts.size || 256
  const time = opts.time ?? 0.25
  const frames = opts.frames || 8
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  document.body.appendChild(canvas)

  const engine = new Engine(canvas, false, {
    preserveDrawingBuffer: true,
    premultipliedAlpha: false,
    alpha: false,
    stencil: false,
    antialias: false,
    powerPreference: 'high-performance'
  }, false)
  const backend = new BabylonBackend(engine)
  const graph = reconstruct(fat)
  const pipeline = new Pipeline(graph, backend)
  const programCamera = new ProgramCameraController(pipeline)
  await pipeline.init(size, size)
  programCamera.commit(graph.camera, time)

  const queue = backend.createFrameExportQueue({ slots: 2 })
  let exported = null
  pipeline.addSink({
    configure (descriptor) { queue.configure(descriptor) },
    submit (textureId, timestamp) {
      if (exported) return false
      return queue.enqueue(textureId, timestamp, (frame, completedTimestamp) => {
        if (exported) return
        exported = {
          width: frame.width,
          height: frame.height,
          rowStride: frame.rowStride,
          data: Array.from(frame.data),
          timestamp: completedTimestamp
        }
      })
    },
    close (options) { queue.close(options) }
  })

  for (let i = 0; i < frames; i++) {
    const refusal = programCamera.preflight(time)
    if (refusal) throw refusal
    pipeline.render(time, 1000 + i)
    queue.poll()
  }
  for (let i = 0; i < 120 && !exported; i++) {
    await new Promise(resolve => setTimeout(resolve, 0))
    queue.poll()
  }
  if (!exported) throw new Error('Babylon frame export did not complete')

  const name = graph.renderSurface
  const surface = pipeline.surfaces.get(name) || pipeline.surfaces.get(String(name).replace(/^global_/, ''))
  const readId = pipeline.frameReadTextures.get(name) ?? surface?.read
  if (!readId) throw new Error('nmRunFrameExport: render surface not found: ' + name)
  const synchronous = await backend.readPixels(readId)
  const out = {
    width: exported.width,
    height: exported.height,
    rowStride: exported.rowStride,
    timestamp: exported.timestamp,
    exported: exported.data,
    synchronous: Array.from(synchronous.data),
    stats: { ...queue.stats }
  }

  try { pipeline.dispose() } catch { /* noop */ }
  try { engine.dispose() } catch { /* noop */ }
  try { canvas.remove() } catch { /* noop */ }
  return out
}

window.nmRunFrameExportAlphaModes = async function () {
  const width = 3
  const height = 2
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  document.body.appendChild(canvas)

  const engine = new Engine(canvas, false, {
    preserveDrawingBuffer: true,
    premultipliedAlpha: false,
    alpha: false,
    stencil: false,
    antialias: false,
    powerPreference: 'high-performance'
  }, false)
  const backend = new BabylonBackend(engine)
  let queue = null

  try {
    await backend.init()
    backend.createTexture('source', {
      width,
      height,
      format: 'rgba8',
      usage: ['render', 'sample']
    })

    // texSubImage2D rows begin at the GL bottom; the exporter must return the top row first.
    const source = new Uint8Array([
      255, 0, 255, 128, 0, 255, 255, 64, 255, 255, 0, 0,
      255, 255, 255, 128, 0, 255, 0, 64, 255, 0, 0, 255
    ])
    const gl = backend.gl
    const sourceRecord = backend.textures.get('source')
    gl.bindTexture(gl.TEXTURE_2D, backend._glTexOf(sourceRecord))
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, source)
    gl.bindTexture(gl.TEXTURE_2D, null)
    engine.wipeCaches(true)

    queue = backend.createFrameExportQueue({ slots: 2 })
    const exportFrame = async (alphaMode, colorSpace = 'srgb') => {
      let completed = null
      queue.configure({ width, height, format: 'rgba8unorm', colorSpace, alphaMode, fps: 60 })
      if (!queue.enqueue('source', 0, frame => { completed = Array.from(frame.data) })) {
        throw new Error(`Failed to enqueue ${alphaMode} frame export`)
      }
      for (let i = 0; i < 120 && !completed; i++) {
        queue.poll()
        if (!completed) await new Promise(resolve => setTimeout(resolve, 0))
      }
      if (!completed) throw new Error(`${alphaMode} frame export did not complete`)
      return completed
    }

    const straight = await exportFrame('straight')
    const opaque = await exportFrame('opaque')
    const premultiplied = await exportFrame('premultiplied')
    const displayP3 = {
      straight: await exportFrame('straight', 'display-p3'),
      opaque: await exportFrame('opaque', 'display-p3'),
      premultiplied: await exportFrame('premultiplied', 'display-p3')
    }
    return {
      width,
      height,
      rowStride: width * 4,
      straight,
      opaque,
      premultiplied,
      displayP3
    }
  } finally {
    try { queue?.close() } catch { /* noop */ }
    try { backend.destroy() } catch { /* noop */ }
    try { engine.dispose() } catch { /* noop */ }
    try { canvas.remove() } catch { /* noop */ }
  }
}

// A `gamut p3` program skips the sRGB clamp, so a display-p3 frame export of an
// extended-range surface returns colors outside sRGB. The reference Pipeline
// installs backend.gamutOf from the graph the renderer reconstructed.
window.nmRunFrameExportGamut = async function ({ p3, srgb }) {
  const canvas = document.createElement('canvas')
  canvas.width = 8
  canvas.height = 8
  document.body.appendChild(canvas)
  const engine = new Engine(canvas, false, {
    preserveDrawingBuffer: true,
    premultipliedAlpha: false,
    alpha: false,
    stencil: false,
    antialias: false,
    powerPreference: 'high-performance'
  }, false)
  const backend = new BabylonBackend(engine)

  try {
    const results = {}
    for (const [name, fat] of [['p3', p3], ['srgb', srgb]]) {
      const pipeline = new Pipeline(reconstruct(fat), backend)
      await pipeline.init(8, 8)
      const gamut = backend.gamutOf ? backend.gamutOf() : null

      backend.createTexture('source', { width: 1, height: 1, format: 'rgba16f', usage: ['render', 'sample'] })
      engine.bindFramebuffer(backend.textures.get('source').rtw)
      backend.gl.clearBufferfv(backend.gl.COLOR, 0, [1.2, 0, 0, 1])
      engine.unBindFramebuffer(backend.textures.get('source').rtw)
      engine.wipeCaches(true)

      const queue = backend.createFrameExportQueue({ slots: 2 })
      queue.configure({ width: 1, height: 1, format: 'rgba8unorm', colorSpace: 'display-p3', alphaMode: 'straight', fps: 60 })
      let completed = null
      if (!queue.enqueue('source', 0, frame => { completed = Array.from(frame.data) })) {
        throw new Error(`Failed to enqueue the ${name} display-p3 frame export`)
      }
      for (let i = 0; i < 120 && !completed; i++) {
        queue.poll()
        if (!completed) await new Promise(resolve => setTimeout(resolve, 0))
      }
      if (!completed) throw new Error(`The ${name} display-p3 frame export did not complete`)
      results[name] = { gamut, pixels: completed }
      queue.close()
      pipeline.dispose()
    }
    return results
  } finally {
    try { backend.destroy() } catch { /* noop */ }
    try { engine.dispose() } catch { /* noop */ }
    try { canvas.remove() } catch { /* noop */ }
  }
}

window.nmRunSingleChannelReadback = async function () {
  const canvas = document.createElement('canvas')
  const engine = new Engine(canvas, false, { antialias: false }, false)
  const backend = new BabylonBackend(engine)
  try {
    await backend.init()
    const gl = backend.gl
    const results = []
    for (const format of ['r8', 'r16f', 'r32f']) {
      const texture = backend.createTexture(format, { width: 3, height: 2, format, usage: ['render', 'sample'] })
      engine.bindFramebuffer(texture.rtw)
      gl.enable(gl.SCISSOR_TEST)
      for (const [row, value] of [[0, 0.25], [1, 0.75]]) {
        gl.scissor(0, row, 3, 1)
        gl.clearBufferfv(gl.COLOR, 0, [value, 0, 0, 1])
      }
      gl.disable(gl.SCISSOR_TEST)
      engine.unBindFramebuffer(texture.rtw)
      const { data } = await backend.readPixels(format)
      results.push({ format, pixels: Array.from(data), error: gl.getError(), packAlignment: gl.getParameter(gl.PACK_ALIGNMENT) })
    }
    return results
  } finally {
    backend.destroy()
    engine.dispose()
  }
}

// Prove the public renderer abandons raw resources on loss and rebuilds only after Babylon has
// restored its managed resources. Chromium's WEBGL_lose_context extension exercises the real path.
window.nmRunRendererContextRestore = async function (fat, opts = {}) {
  const size = opts.size || 256
  const time = opts.time ?? 0.25
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  document.body.appendChild(canvas)
  const engine = new Engine(canvas, false, {
    preserveDrawingBuffer: true,
    premultipliedAlpha: false,
    alpha: false,
    stencil: false,
    antialias: false,
    powerPreference: 'high-performance'
  }, false)

  let resolveLost
  let resolveRestored
  const lost = new Promise(resolve => { resolveLost = resolve })
  const restored = new Promise(resolve => { resolveRestored = resolve })
  const nm = new NoisemakerRenderer(engine, {
    Pipeline,
    size,
    onContextLost: resolveLost,
    onContextRestored: resolveRestored
  })
  const rendererLostObserver = nm._contextLostObserver
  const rendererRestoredObserver = nm._contextRestoredObserver
  await nm.loadGraph(fat)
  nm.renderFrame(time, 999)
  const before = Array.from((await nm.readPixels()).data)
  const originalPipeline = nm.pipeline

  const queue = nm.createFrameExportQueue({ slots: 2 })
  let sinkCloseOptions = null
  nm.addSink({
    configure (descriptor) { queue.configure(descriptor) },
    submit (textureId, timestamp) { return queue.enqueue(textureId, timestamp, () => {}) },
    close (options) {
      sinkCloseOptions = options || {}
      queue.close(options)
    }
  })

  const extension = engine._gl.getExtension('WEBGL_lose_context')
  if (!extension) throw new Error('WEBGL_lose_context is unavailable')
  extension.loseContext()
  await Promise.race([
    lost,
    new Promise((_, reject) => setTimeout(() => reject(new Error('context loss timeout')), 5000))
  ])
  await new Promise(resolve => setTimeout(resolve, 0))
  extension.restoreContext()
  await Promise.race([
    restored,
    new Promise((_, reject) => setTimeout(() => reject(new Error('context restoration timeout')), 10000))
  ])

  const replacementPipeline = nm.pipeline
  nm.renderFrame(time, 1000)
  const after = Array.from((await nm.readPixels()).data)
  nm.dispose()
  await new Promise(resolve => setTimeout(resolve, 0))
  const out = {
    pipelineReplaced: !!replacementPipeline && replacementPipeline !== originalPipeline,
    sinkCloseOptions,
    before,
    after,
    contextLostObserversRemoved: Number(!engine.onContextLostObservable.observers.includes(rendererLostObserver)),
    contextRestoredObserversRemoved: Number(!engine.onContextRestoredObservable.observers.includes(rendererRestoredObserver))
  }

  try { engine.dispose() } catch { /* noop */ }
  try { canvas.remove() } catch { /* noop */ }
  return out
}

// GOLDEN path: the SAME vendored Pipeline + fat graph, driven by the reference `WebGL2Backend`
// instead of `BabylonBackend`. This is the purest parity test — identical engine, only the
// backend differs — and it lets the harness mint its own goldens with no sibling checkout.
window.nmRunFatGraphWebGL2 = async function (fat, opts = {}) {
  // size is a number (square frame) or [width, height] (a frame that is not square).
  const [size, sizeH] = Array.isArray(opts.size) ? opts.size : [opts.size || 256, opts.size || 256]
  const time = (opts.time ?? 0.25)
  const frames = opts.frames || 8

  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = sizeH
  document.body.appendChild(canvas)
  const gl = canvas.getContext('webgl2', {
    preserveDrawingBuffer: true, premultipliedAlpha: false, alpha: false,
    stencil: false, antialias: false, powerPreference: 'high-performance'
  })

  const backend = new WebGL2Backend(gl, canvas)
  const graph = reconstruct(fat)
  const pipeline = new Pipeline(graph, backend)
  const programCamera = new ProgramCameraController(pipeline)
  try {
    await pipeline.init(size, sizeH)
    if (opts.tileRegion) pipeline.setTileRegion(opts.tileRegion)
    // Deterministic external-input fixtures: identical host sources on the reference
    // backend (see nmRunFatGraph above). No-op by default.
    let appliedExternal = null
    if (opts.external) {
      appliedExternal = await nmApplyExternalInputs(pipeline, backend, null, fat, opts.external, size)
    }
    programCamera.commit(graph.camera, time)

    const ts = opts.timestep || 0
    for (let i = 0; i < frames; i++) {
      const frameTime = ts > 0 ? (time + i * ts) % 1 : time
      const refusal = programCamera.preflight(frameTime)
      if (refusal) throw refusal
      pipeline.render(frameTime)
    }

    const name = graph.renderSurface
    const surf = pipeline.surfaces.get(name) || pipeline.surfaces.get(String(name).replace(/^global_/, ''))
    let readId = pipeline.frameReadTextures.get(name)
    if (!readId && surf) readId = surf.read
    if (!readId) throw new Error('nmRunFatGraphWebGL2: render surface not found: ' + name)

    const px = await backend.readPixels(readId)
    const out = { width: px.width, height: px.height, data: Array.from(px.data), readId, renderSurface: name, external: appliedExternal }
    return out
  } finally {
    try { pipeline.dispose() } catch { /* noop */ }
    try { gl.getExtension('WEBGL_lose_context')?.loseContext() } catch { /* noop */ }
    try { canvas.remove() } catch { /* noop */ }
  }
}

// Cubemap bake: drive the REUSED Pipeline.renderCubemap() (6-face loop — per face it sets the
// cubeBasis mat3, renders, reads back the output surface) through the BabylonBackend. No new backend
// code: setUniform('cubeBasis', mat3) lands in pass.uniforms → _bindUniforms → setMatrix3x3, and the
// per-face raymarch is the same MRT pass already proven byte-identical. Returns 6 faces in GL order
// (+X,-X,+Y,-Y,+Z,-Z), each { width, height, data } RGBA8 top-down (backend.readPixels).
window.nmRunCubemap = async function (fat, opts = {}) {
  const size = opts.size || 256
  const time = (opts.time ?? 0.25)
  const outputSurface = opts.outputSurface || fat.renderSurface || 'o0'
  const canvas = document.createElement('canvas')
  canvas.width = size; canvas.height = size
  document.body.appendChild(canvas)
  const engine = new Engine(canvas, false, { preserveDrawingBuffer: true, premultipliedAlpha: false, alpha: false, stencil: false, antialias: false, powerPreference: 'high-performance' }, false)
  const backend = new BabylonBackend(engine)
  const graph = reconstruct(fat)
  const pipeline = new Pipeline(graph, backend)
  const programCamera = new ProgramCameraController(pipeline)
  await pipeline.init(size, size)
  programCamera.commit(graph.camera, time)
  const refusal = programCamera.preflight(time)
  if (refusal) throw refusal
  const faces = await pipeline.renderCubemap({ size, outputSurface, time })
  const out = { faces: faces.map(f => ({ width: f.width, height: f.height, data: Array.from(f.data) })) }
  try { engine.dispose(); canvas.remove() } catch { /* noop */ }
  return out
}

// Same render, but driven through the consumer-facing NoisemakerRenderer host (loadGraph →
// renderFrame → stable output texture → readPixels). Proves the integration surface is itself
// pixel-parity, not just the raw backend path.
window.nmRunViaRenderer = async function (fat, opts = {}) {
  const size = opts.size || 256
  const time = (opts.time ?? 0.25)
  const frames = opts.frames || 8
  const ts = opts.timestep || 0
  const canvas = document.createElement('canvas')
  canvas.width = size; canvas.height = size
  document.body.appendChild(canvas)
  const engine = new Engine(canvas, false, { preserveDrawingBuffer: true, premultipliedAlpha: false, alpha: false, stencil: false }, false)
  const nm = new NoisemakerRenderer(engine, { Pipeline, size })
  try {
    await nm.loadGraph(fat)
    const afterLoadCamera = nm.pipeline?.viewContext?.camera?.toJSON?.() ?? null
    for (let i = 0; i < frames; i++) nm.renderFrame(ts > 0 ? (time + i * ts) % 1 : time)
    const px = await nm.readPixels()
    const camera = nm.pipeline?.viewContext?.camera?.toJSON?.() ?? null
    return { width: px.width, height: px.height, data: Array.from(px.data), afterLoadCamera, camera }
  } finally {
    try { nm.dispose(); engine.dispose(); canvas.remove() } catch { /* noop */ }
  }
}

window.nmRunRendererFrames = async function (fat, opts = {}) {
  const size = opts.size || 64
  const times = Array.isArray(opts.times) && opts.times.length > 0 ? opts.times : [opts.time ?? 0.25]
  const canvas = document.createElement('canvas')
  canvas.width = size; canvas.height = size
  document.body.appendChild(canvas)
  const engine = new Engine(canvas, false, { preserveDrawingBuffer: true, premultipliedAlpha: false, alpha: false, stencil: false }, false)
  const nm = new NoisemakerRenderer(engine, { Pipeline, size })
  try {
    await nm.loadGraph(fat)
    const afterLoadCamera = nm.pipeline?.viewContext?.camera?.toJSON?.() ?? null
    const frames = []
    for (const t of times) {
      nm.renderFrame(t)
      const px = await nm.readPixels()
      frames.push({
        time: t,
        camera: nm.pipeline?.viewContext?.camera?.toJSON?.() ?? null,
        width: px.width,
        height: px.height,
        data: Array.from(px.data)
      })
    }
    return { afterLoadCamera, frames }
  } finally {
    try { nm.dispose(); engine.dispose(); canvas.remove() } catch { /* noop */ }
  }
}

// Cubemap bake through the consumer host (NoisemakerRenderer.renderCubemap) — proves the public
// API bakes a real Babylon-native cube InternalTexture, not just the bare Pipeline path.
window.nmRunCubemapViaRenderer = async function (fat, opts = {}) {
  const size = opts.size || 256
  const time = (opts.time ?? 0.25)
  const canvas = document.createElement('canvas')
  canvas.width = size; canvas.height = size
  document.body.appendChild(canvas)
  const engine = new Engine(canvas, false, { preserveDrawingBuffer: true, premultipliedAlpha: false, alpha: false, stencil: false }, false)
  const nm = new NoisemakerRenderer(engine, { Pipeline, size })
  await nm.loadGraph(fat)
  const { faces, cubeTexture } = await nm.renderCubemap({ size, time, outputSurface: opts.outputSurface })
  const out = {
    faces: faces.map(f => ({ width: f.width, height: f.height, data: Array.from(f.data) })),
    cube: { isCube: !!cubeTexture?.isCube, width: cubeTexture?.width ?? null, isReady: !!cubeTexture?.isReady }
  }
  try { nm.dispose(); engine.dispose(); canvas.remove() } catch { /* noop */ }
  return out
}

window.nmRunVideoFrameUpload = async function () {
  if (typeof VideoFrame !== 'function') throw new Error('VideoFrame not supported in this environment')
  const canvas = document.createElement('canvas')
  canvas.width = 4
  canvas.height = 4
  document.body.appendChild(canvas)

  const engine = new Engine(canvas, false, {
    preserveDrawingBuffer: true,
    premultipliedAlpha: false,
    alpha: false,
    stencil: false,
    antialias: false,
    powerPreference: 'high-performance'
  }, false)
  const backend = new BabylonBackend(engine)

  try {
    await backend.init()

    // 1. Plain VideoFrame
    const srcCanvas = document.createElement('canvas')
    srcCanvas.width = 4
    srcCanvas.height = 2
    const ctx = srcCanvas.getContext('2d')
    ctx.fillStyle = '#ff0000'
    ctx.fillRect(0, 0, 4, 2)

    const frame = new VideoFrame(srcCanvas, { timestamp: 0 })
    const dims = backend.updateTextureFromSource('cam', frame, { flipY: true })
    // Synchronous release: caller owns frame and can close it immediately
    frame.close()

    const rec = backend.textures.get('cam')
    const readback = await backend.readPixels('cam')

    // 2. Anamorphic display scaling rejection
    const scaledFrame = new VideoFrame(srcCanvas, {
      timestamp: 1000,
      displayWidth: 8,
      displayHeight: 2
    })
    const rejectedDims = backend.updateTextureFromSource('cam_scaled', scaledFrame)
    scaledFrame.close()

    // 3. Rotated VideoFrame (90 deg)
    const rotFrame = new VideoFrame(srcCanvas, {
      timestamp: 2000,
      rotation: 90
    })
    const rotDims = backend.updateTextureFromSource('cam_rot', rotFrame)
    rotFrame.close()

    return {
      uploadedWidth: dims.width,
      uploadedHeight: dims.height,
      hasTexture: !!rec,
      recWidth: rec?.width,
      recHeight: rec?.height,
      readbackLength: readback.data.length,
      firstPixelR: readback.data[0],
      firstPixelG: readback.data[1],
      rejectedWidth: rejectedDims.width,
      rejectedHeight: rejectedDims.height,
      rotWidth: rotDims.width,
      rotHeight: rotDims.height
    }
  } finally {
    try { backend.destroy() } catch { /* noop */ }
    try { engine.dispose() } catch { /* noop */ }
    try { canvas.remove() } catch { /* noop */ }
  }
}

window.nmCompileEffectGraph = compileGraph
window.nmReady = true

window.nmRunPersistentMemory = async function ({ reference = false, persistent = false, readFirst = false, storageOnly = false } = {}) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 8
  document.body.appendChild(canvas)
  const engine = reference ? null : new Engine(canvas, false, {
    preserveDrawingBuffer: true, premultipliedAlpha: false, antialias: false
  }, false)
  const gl = engine ? engine._gl : canvas.getContext('webgl2')
  const backend = reference ? new WebGL2Backend(gl, canvas) : new BabylonBackend(engine)
  const update = '#version 300 es\nprecision highp float;\nout vec4 fragColor;\nvoid main(){fragColor=vec4(0.2,0.6,0.8,1.0);}'
  const show = '#version 300 es\nprecision highp float;\nuniform sampler2D source;\nout vec4 fragColor;\nvoid main(){fragColor=texture(source,vec2(0.5));}'
  const producer = { id: 'update_memory', program: 'update', inputs: {},
    [storageOnly ? 'storageTextures' : 'outputs']: { color: 'global_memory' },
    conditions: { runIf: [{ uniform: 'frame', equals: 0 }] } }
  const consumer = { id: 'show_memory', program: 'show', inputs: { source: 'global_memory' },
    outputs: { color: 'result' } }
  const graph = { passes: readFirst ? [consumer, producer] : [producer, consumer],
    textures: new Map([
      ['global_memory', { width: 'screen', height: 'screen', format: 'rgba8', persistent }],
      ['result', { width: 'screen', height: 'screen', format: 'rgba8', usage: ['render', 'sample'] }]
    ]), programs: { update: { source: update }, show: { source: show } } }
  const pipeline = new Pipeline(graph, backend)
  const pixels = [], counts = []
  // Count pass executions by pass id. lastPassCount reports engine-internal
  // work as well, so it cannot prove that a runIf-gated producer skipped; the
  // per-id tally measures the producer and consumer themselves.
  const executions = {}
  const executePass = backend.executePass.bind(backend)
  backend.executePass = (pass, ...rest) => {
    const id = pass?.id ?? 'unknown'
    executions[id] = (executions[id] || 0) + 1
    return executePass(pass, ...rest)
  }
  try {
    await pipeline.init(8, 8)
    for (const time of [0, 0.016, 0.032, 0.048]) {
      pipeline.render(time)
      counts.push(pipeline.lastPassCount)
      pixels.push(Array.from((await backend.readPixels('result')).data.slice(0, 4)))
    }
    return { pixels, counts, executions }
  } finally {
    pipeline.dispose()
    engine?.dispose()
    if (reference) gl.getExtension('WEBGL_lose_context')?.loseContext()
    canvas.remove()
  }
}
