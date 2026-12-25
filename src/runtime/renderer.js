// renderer.js — NoisemakerRenderer: the consumer-facing host that drives the reference
// Pipeline (via BabylonBackend) and exposes the result as a STABLE Babylon texture any
// material/layer/post-process can sample.
//
// The reference `Pipeline` class is injected (options.Pipeline) rather than hard-imported, so
// this module stays decoupled from the reference repo layout: a host bundles the reference
// runtime (or a vendored copy) and passes the class in. See examples/ for a wired demo.

import { Constants } from '@babylonjs/core/Engines/constants.js'
import { BabylonBackend } from './babylonBackend.js'

const CAMERA_FIELDS = Object.freeze({
  pos: Object.freeze({ type: 'vec3', default: Object.freeze([0, 0, 5]), range: Object.freeze([-100, 100]) }),
  target: Object.freeze({ type: 'vec3', default: Object.freeze([0, 0, 0]), range: Object.freeze([-100, 100]) }),
  up: Object.freeze({ type: 'vec3', default: Object.freeze([0, 1, 0]), range: Object.freeze([-1, 1]) }),
  fov: Object.freeze({ type: 'float', default: 60, range: Object.freeze([1, 179]) }),
  height: Object.freeze({ type: 'float', default: 2, range: Object.freeze([0.01, 100]) }),
  near: Object.freeze({ type: 'float', default: 0.1, range: Object.freeze([1e-4, 1e4]) }),
  far: Object.freeze({ type: 'float', default: 1e3, range: Object.freeze([1e-4, 1e4]) })
})

function validateProgramCamera (camera) {
  if (camera === null || typeof camera !== 'object' || Array.isArray(camera)) {
    throw new TypeError('camera must be an object')
  }
  for (const name of Object.keys(camera)) {
    if (!Object.hasOwn(CAMERA_FIELDS, name)) throw new TypeError(`camera has no field '${name}'`)
  }
  for (const [name, spec] of Object.entries(CAMERA_FIELDS)) {
    const value = camera[name]
    if (spec.type === 'vec3') {
      const valid = value != null && typeof value === 'object' && value.length === 3 &&
        [0, 1, 2].every(i => typeof value[i] === 'number' && Number.isFinite(value[i]))
      if (!valid) throw new TypeError(`camera.${name} must be three finite numbers`)
    } else if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new TypeError(`camera.${name} must be a finite number`)
    }
  }
  if ([0, 1, 2].every(i => Math.fround(camera.pos[i]) === Math.fround(camera.target[i]))) {
    throw new RangeError('camera.pos must not equal camera.target')
  }
  if (!(camera.fov > 0 && camera.fov <= 179)) {
    throw new RangeError(`camera.fov must be greater than 0 and at most 179 degrees (got ${camera.fov})`)
  }
  if (!(camera.height > 0)) {
    throw new RangeError(`camera.height must be greater than 0 (got ${camera.height})`)
  }
  if (!(camera.near > 0)) {
    throw new RangeError(`camera.near must be greater than 0 (got ${camera.near})`)
  }
  if (!(camera.far > camera.near)) {
    throw new RangeError(`camera.far must be greater than camera.near (got ${camera.far})`)
  }
  return camera
}

function readCameraState (camera) {
  const state = {}
  const source = camera?._state && typeof camera._state === 'object'
    ? camera._state
    : (typeof camera?.toJSON === 'function' ? camera.toJSON() : camera)
  for (const [name, spec] of Object.entries(CAMERA_FIELDS)) {
    const value = source?.[name]
    if (value === undefined) {
      state[name] = spec.type === 'vec3' ? [...spec.default] : spec.default
    } else {
      state[name] = spec.type === 'vec3' && value != null && typeof value === 'object' && value.length === 3
        ? [value[0], value[1], value[2]]
        : value
    }
  }
  return state
}

// Program-camera commit and per-frame bound-field preflight, matching upstream
// CanvasRenderer._commitProgramCamera and _preflightCamera without hard-importing
// the vendored engine core.
export class ProgramCameraController {
  constructor (pipeline) {
    this.pipeline = pipeline
    this.programCamera = null
    this._literalPending = null
  }

  _camera () {
    const camera = this.pipeline?.viewContext?.camera
    return camera && typeof camera.set === 'function' ? camera : null
  }

  commit (programCamera, normalizedTime = 0) {
    this.programCamera = programCamera && typeof programCamera === 'object' &&
      programCamera.fields && typeof programCamera.fields === 'object'
      ? programCamera
      : null
    this._literalPending = null
    const camera = this._camera()
    if (camera?._written && typeof camera._written.clear === 'function') {
      camera._written.clear()
    }
    if (!this.programCamera || !camera) return null
    const bound = Array.isArray(this.programCamera.bound) ? this.programCamera.bound : []
    const literal = {}
    for (const [name, value] of Object.entries(this.programCamera.fields)) {
      if (!bound.includes(name)) literal[name] = value
    }
    this._literalPending = literal
    return this.preflight(normalizedTime)
  }

  preflight (normalizedTime) {
    const programCamera = this.programCamera
    const pending = this._literalPending
    const bound = Array.isArray(programCamera?.bound) ? programCamera.bound : []
    if (!programCamera || (bound.length === 0 && !pending)) return null
    const camera = this._camera()
    if (!camera) return null

    const state = readCameraState(camera)
    const hostWritten = camera._written instanceof Set ? camera._written : null
    const candidate = {}
    try {
      for (const [name, value] of Object.entries(pending ?? {})) {
        if (!hostWritten?.has(name)) {
          candidate[name] = Array.isArray(value) ? [...value] : value
        }
      }
      if (bound.length > 0) {
        const resolve = this.pipeline?.resolveUniformValue
        if (typeof resolve !== 'function') {
          throw new TypeError('Pipeline.resolveUniformValue is required to evaluate bound camera fields')
        }
        for (const name of bound) {
          if (hostWritten?.has(name)) continue
          if (!Object.hasOwn(CAMERA_FIELDS, name)) {
            throw new TypeError(`camera has no field '${name}'`)
          }
          const [min, max] = CAMERA_FIELDS[name].range
          const resolved = resolve.call(this.pipeline, programCamera.fields[name], normalizedTime, { min, max })
          candidate[name] = Array.isArray(resolved) ? [...resolved] : resolved
        }
      }
      validateProgramCamera({ ...state, ...candidate })
    } catch (error) {
      const refusal = new RangeError(`The program camera at time ${normalizedTime} is refused: ${error.message}`)
      refusal.code = 'ERR_CAMERA_REFUSED'
      refusal.time = normalizedTime
      return refusal
    }

    if (Object.keys(candidate).length > 0) {
      camera.set(candidate)
    }
    this._literalPending = null
    if (hostWritten && typeof hostWritten.clear === 'function') {
      hostWritten.clear()
    }
    return null
  }
}

// Fat graph (tools/export-fat-graph.mjs) -> the runtime graph shape Pipeline consumes.
export function reconstructGraph (fat) {
  const graph = {
    id: fat.id,
    source: fat.source,
    renderSurface: fat.renderSurface,
    passes: fat.passes,
    programs: fat.programs, // plain object; Pipeline.resolveProgramSpec handles object or Map
    textures: new Map(Object.entries(fat.textures || {})),
    allocations: new Map()
  }
  if (fat.shaders !== undefined) graph.shaders = fat.shaders
  if (fat.camera !== undefined) graph.camera = fat.camera
  if (fat.gamut !== undefined) graph.gamut = fat.gamut
  if (fat.elementKeys !== undefined) graph.elementKeys = fat.elementKeys
  if (fat.stepStateKeys !== undefined) graph.stepStateKeys = fat.stepStateKeys
  if (fat.mediaSteps !== undefined) graph.mediaSteps = fat.mediaSteps
  if (fat._isScene !== undefined) graph._isScene = fat._isScene
  if (fat.sceneIR !== undefined) graph.sceneIR = fat.sceneIR
  return graph
}

export class NoisemakerRenderer {
  /**
   * @param {import('@babylonjs/core').AbstractEngine} engine
   * @param {{ Pipeline: any, size?: number, onContextLost?: Function, onContextRestored?: Function, onError?: Function }} options
   *   `Pipeline` is the reference Pipeline class.
   */
  constructor (engine, options = {}) {
    this.engine = engine
    this._Pipeline = options.Pipeline
    this.size = options.size || 256
    this.backend = null
    this.pipeline = null
    this.graph = null
    this._outId = '__nm_output'
    this._outputTexture = null
    this._time = 0
    this._programCamera = null
    this._cameraRefusing = false
    this._fatGraph = null
    this._loadOptions = {}
    this._pendingInitialLoad = null
    this._isContextLost = false
    this._disposed = false
    this._lifecycleGeneration = 0
    this._resizeGeneration = 0
    this._lastBackendInvalidationGeneration = -1
    this._invalidatedBackends = new Set()
    this._onContextLost = options.onContextLost || null
    this._onContextRestored = options.onContextRestored || null
    this._onError = options.onError || null
    this._contextLostObserver = this.engine?.onContextLostObservable?.add?.(() => this._handleContextLost()) ?? null
    this._contextRestoredObserver = this.engine?.onContextRestoredObservable?.add?.(() => {
      this._handleContextRestored().catch(error => this._reportError(error))
    }) ?? null
  }

  /** Compile/load a fat graph and prepare the pipeline + a stable output texture. */
  async loadGraph (fatGraph, opts = {}) {
    if (!this._Pipeline) throw new Error('NoisemakerRenderer requires options.Pipeline (the reference Pipeline class).')
    if (this._disposed) throw new Error('NoisemakerRenderer is disposed')
    if (fatGraph._isScene || fatGraph.sceneIR) throw new Error('Babylon.js requires an effect graph.')
    const generation = this._advanceLifecycle()
    const loadOptions = { ...opts }
    this._pendingInitialLoad = this._fatGraph
      ? null
      : { fatGraph, opts: loadOptions, resizeGeneration: this._resizeGeneration }
    return this._loadGraph(fatGraph, loadOptions, generation)
  }

  /** @private Build a fresh backend/pipeline without exposing a partially initialized result. */
  async _loadGraph (fatGraph, opts = {}, generation = this._lifecycleGeneration) {
    const size = opts.size || this.size
    const resizeGeneration = this._resizeGeneration
    let effectiveSize = size
    const backend = new BabylonBackend(this.engine)
    const graph = reconstructGraph(fatGraph)
    // Forward host options into the Pipeline (e.g. `texturePooling: true` consumes the
    // analyzer's physical allocation plan). `Pipeline` is the only key the
    // Pipeline constructor itself must not see.
    const { Pipeline: _pipelineClass, ...pipelineOptions } = opts
    const pipeline = new this._Pipeline(graph, backend, pipelineOptions)

    try {
      await pipeline.init(size, size)
      if (!this._isLifecycleCurrent(generation) || this._isContextLost || this._disposed) {
        this._disposeStalePipeline(pipeline, generation)
        return null
      }
      if (this._resizeGeneration !== resizeGeneration) {
        effectiveSize = this.size
      }
      if (effectiveSize !== size) pipeline.resize?.(effectiveSize, effectiveSize)
      backend.createTexture(this._outId, {
        width: effectiveSize, height: effectiveSize, format: 'rgba16f', usage: ['render', 'sample']
      })
    } catch (error) {
      this._disposeStalePipeline(pipeline, generation)
      if (!this._isLifecycleCurrent(generation) || this._isContextLost || this._disposed) return null
      this._pendingInitialLoad = null
      throw error
    }

    if (!this._isLifecycleCurrent(generation) || this._isContextLost || this._disposed) {
      this._disposeStalePipeline(pipeline, generation)
      return null
    }

    const previousPipeline = this.pipeline
    this.size = effectiveSize
    this._fatGraph = fatGraph
    this._loadOptions = this._resizeGeneration !== resizeGeneration
      ? { ...opts, size: effectiveSize }
      : { ...opts }
    this._pendingInitialLoad = null
    this.backend = backend
    this.graph = graph
    this.pipeline = pipeline
    this._outputTexture = backend.textures.get(this._outId).thin
    this._programCamera = new ProgramCameraController(pipeline)
    this._cameraRefusing = false
    this._programCamera.commit(graph.camera, this._time ?? 0)

    if (previousPipeline && previousPipeline !== pipeline) {
      try { previousPipeline.dispose?.() } catch { /* noop */ }
    }
    return this
  }

  /** @private Invalidate pending lifecycle work and record unsafe backend generations. */
  _advanceLifecycle ({ backendLost = false } = {}) {
    this._lifecycleGeneration++
    if (backendLost) this._lastBackendInvalidationGeneration = this._lifecycleGeneration
    return this._lifecycleGeneration
  }

  /** @private */
  _isLifecycleCurrent (generation) { return this._lifecycleGeneration === generation }

  /** @private Dispose an initialization result that completed after invalidation. */
  _disposeStalePipeline (pipeline, generation) {
    if (!pipeline || pipeline === this.pipeline) return
    const backendLost = this._lastBackendInvalidationGeneration > generation
    const backend = pipeline.backend
    try { pipeline.dispose?.(backendLost ? { backendLost: true } : {}) } catch { /* noop */ }
    if (backendLost) this._retireInvalidatedBackend(backend)
  }

  /** @private Retain invalid GPU state until restoration, or clean it immediately once safe. */
  _retireInvalidatedBackend (backend) {
    if (!backend) return
    if (this._isContextLost && !this._disposed) {
      this._invalidatedBackends.add(backend)
      return
    }
    try { backend.destroy?.({ abandonRawResources: true }) } catch (error) { this._reportError(error) }
  }

  /** @private Dispose Babylon-managed state while abandoning invalid raw WebGL handles. */
  _destroyInvalidatedBackends () {
    const backends = [...this._invalidatedBackends]
    this._invalidatedBackends.clear()
    for (const backend of backends) {
      try { backend.destroy?.({ abandonRawResources: true }) } catch (error) { this._reportError(error) }
    }
  }

  /** @private Close sinks immediately without touching lost GPU handles. */
  _handleContextLost () {
    if (this._disposed || this._isContextLost) return
    this._advanceLifecycle({ backendLost: true })
    this._isContextLost = true

    const deadPipeline = this.pipeline
    if (this.backend) this._invalidatedBackends.add(this.backend)
    this.pipeline = null
    this.backend = null
    this.graph = null
    this._programCamera = null
    this._cameraRefusing = false
    this._outputTexture = null
    try { deadPipeline?.dispose?.({ backendLost: true }) } catch (error) { this._reportError(error) }
    try { this._onContextLost?.() } catch (error) { this._reportError(error) }
  }

  /** @private Release Babylon-managed remnants, then rebuild against the restored context. */
  async _handleContextRestored () {
    if (this._disposed || !this._isContextLost) return
    const generation = this._advanceLifecycle()
    this._destroyInvalidatedBackends()
    this._isContextLost = false

    const recoveryGraph = this._fatGraph || this._pendingInitialLoad?.fatGraph || null
    const recoveryOptions = this._fatGraph
      ? this._loadOptions
      : (this._pendingInitialLoad
          ? (this._resizeGeneration !== this._pendingInitialLoad.resizeGeneration
              ? { ...this._pendingInitialLoad.opts, size: this.size }
              : { ...this._pendingInitialLoad.opts })
          : this._loadOptions)
    if (recoveryGraph) {
      const restored = await this._loadGraph(recoveryGraph, recoveryOptions, generation)
      if (!restored || !this._isLifecycleCurrent(generation)) return
    }
    try { this._onContextRestored?.() } catch (error) { this._reportError(error) }
  }

  /** @private */
  _reportError (error) {
    if (typeof this._onError !== 'function') return
    try { this._onError(error) } catch { /* noop */ }
  }

  /** @private */
  _removeContextObservers () {
    if (this._contextLostObserver) {
      this.engine?.onContextLostObservable?.remove?.(this._contextLostObserver)
      this._contextLostObserver = null
    }
    if (this._contextRestoredObserver) {
      this.engine?.onContextRestoredObservable?.remove?.(this._contextRestoredObserver)
      this._contextRestoredObserver = null
    }
  }

  /** Render one frame at a normalized 0..1 time and refresh the stable output texture. */
  renderFrame (normalizedTime, presentationTimestamp) {
    if (!this.pipeline || this._isContextLost) return
    const time = normalizedTime ?? this._time
    const refusal = this._programCamera?.preflight(time) ?? null
    if (refusal) {
      if (!this._cameraRefusing) {
        this._cameraRefusing = true
        this._reportError(refusal)
      }
      return
    }
    this._cameraRefusing = false
    this._time = time
    this.pipeline.render(this._time, presentationTimestamp)
    const id = this._resolveRenderSurfaceId()
    if (id) this.backend.copyTexture(id, this._outId)
  }

  /** Register an output sink on the active pipeline. */
  addSink (sink) {
    if (!this.pipeline) {
      throw new Error('NoisemakerRenderer has no active pipeline; load a graph before adding a sink')
    }
    if (typeof this.pipeline.addSink !== 'function') {
      throw new Error('Active Noisemaker pipeline does not support output sinks')
    }
    return this.pipeline.addSink(sink)
  }

  /**
   * Check if any registered output sink requests deferring the current render tick.
   * Returns false when uninstantiated, disposed, or during context loss.
   * @returns {boolean}
   */
  shouldDeferRender () {
    return Boolean(this.pipeline?.shouldDeferRender?.())
  }

  /** Create a non-blocking frame-export queue for the active Babylon backend. */
  createFrameExportQueue (options = {}) {
    if (!this.pipeline) {
      throw new Error('NoisemakerRenderer has no active pipeline; load a graph before creating a frame export queue')
    }
    const backend = this.pipeline.backend
    if (typeof backend?.createFrameExportQueue !== 'function') return null
    return backend.createFrameExportQueue(options)
  }

  _resolveRenderSurfaceId () {
    const name = this.graph.renderSurface
    if (!name) return null
    const surf = this.pipeline.surfaces.get(name) ||
      this.pipeline.surfaces.get(String(name).replace(/^global_/, ''))
    return this.pipeline.frameReadTextures.get(name) ?? surf?.read ?? null
  }

  /** A stable Babylon ThinTexture of the latest rendered frame (for EffectWrapper/PostProcess). */
  get outputTexture () { return this._outputTexture }

  /** The raw InternalTexture of the stable output — wrap in a scene `Texture` for StandardMaterial:
   *    const t = new Texture(null, scene); t._texture = nm.outputInternalTexture;  mat.diffuseTexture = t; */
  get outputInternalTexture () { return this.backend?.textures.get(this._outId)?.internal ?? null }

  /** Inject/override a DSL/effect uniform at runtime (oscillators, params, …). */
  setUniform (name, value) { this.pipeline?.setUniform?.(name, value) }

  /** State key for one named resource of a keyed (`_id:`) element, or null. */
  keyOf (elementId, name) {
    const keys = this.pipeline?.graph?.elementKeys
    if (!keys || !Object.hasOwn(keys, elementId)) return null
    const state = keys[elementId]?.state
    return state && Object.hasOwn(state, name) ? state[name] : null
  }

  /** Own state keys for one compiled step index (`step.temp`), or null. */
  stateKeysOf (stepIndex) {
    const keys = this.pipeline?.graph?.stepStateKeys
    if (!keys || !Object.hasOwn(keys, stepIndex)) return null
    return { ...keys[stepIndex].state }
  }

  /** Move live state from one key to another in the running pipeline. */
  moveState (fromKey, toKey) {
    return this.pipeline?.moveState?.(fromKey, toKey) ?? false
  }

  /** Resize the render + output to a new square size. */
  resize (size) {
    this._resizeGeneration++
    this.size = size
    this._loadOptions = { ...this._loadOptions, size }
    this.pipeline?.resize?.(size, size)
    this.backend?.destroyTexture?.(this._outId)
    this.backend?.createTexture?.(this._outId, { width: size, height: size, format: 'rgba16f', usage: ['render', 'sample'] })
    this._outputTexture = this.backend?.textures.get(this._outId)?.thin ?? null
  }

  /** Read the current output as top-down linear 8-bit RGBA (parity/export use). */
  async readPixels () { return this.backend.readPixels(this._outId) }

  /**
   * Bake the loaded composition into a cubemap. The graph must end in a cubemap renderer
   * (`renderCubemapSurface`/`renderCubemap3d`) writing to `outputSurface`. Drives the reused
   * `Pipeline.renderCubemap()` (6-face loop: per face it sets the `cubeBasis` camera basis,
   * renders, and reads back the surface), then bakes the faces into a **Babylon-native cube
   * `InternalTexture`** — the parallel of the HLSL port's Unity-native cubemap. Where the reference
   * hands back 6 CPU buffers, here you also get a GPU cube texture ready for a skybox / PBR
   * reflection. Each backend renders its own faces, so this is byte-identical to the reference
   * (all 6 faces verified max-abs-diff 0).
   *
   * @returns {Promise<{ faces: Array<{width:number,height:number,data:Uint8Array}>, cubeTexture: import('@babylonjs/core').InternalTexture }>}
   *   faces in GL order (+X,-X,+Y,-Y,+Z,-Z), RGBA8 top-down; cubeTexture wraps them on the GPU.
   */
  async renderCubemap (opts = {}) {
    if (this._disposed || this._isContextLost) return null
    if (!this.pipeline?.renderCubemap) throw new Error('NoisemakerRenderer.renderCubemap: the injected Pipeline has no renderCubemap() (update the reference engine).')
    const generation = this._lifecycleGeneration
    const size = opts.size || this.size
    const outputSurface = opts.outputSurface || this.graph?.renderSurface || 'o0'
    const time = opts.time ?? this._time
    const refusal = this._programCamera?.preflight(time) ?? null
    if (refusal) throw refusal
    const faces = await this.pipeline.renderCubemap({ size, outputSurface, time })
    if (!this._isLifecycleCurrent(generation) || this._isContextLost || this._disposed) return null
    // Babylon's cube face order is +X,-X,+Y,-Y,+Z,-Z — identical to the reference, so the 6 buffers
    // drop straight in. invertY:false (readPixels already delivered top-down image rows).
    const data = faces.map(f => (f.data instanceof Uint8Array ? f.data : Uint8Array.from(f.data)))
    const cube = this.engine.createRawCubeTexture(
      data, size, Constants.TEXTUREFORMAT_RGBA, Constants.TEXTURETYPE_UNSIGNED_BYTE,
      false, false, Constants.TEXTURE_NEAREST_SAMPLINGMODE, null
    )
    if (this._cubeInternal && this._cubeInternal !== cube) { try { this._cubeInternal.dispose?.() } catch { /* noop */ } }
    this._cubeInternal = cube
    return { faces, cubeTexture: cube }
  }

  /** The raw cube `InternalTexture` from the last renderCubemap() — wrap in a scene `CubeTexture`:
   *    const ct = new CubeTexture('', scene); ct._texture = nm.cubeInternalTexture; scene.reflectionTexture = ct; */
  get cubeInternalTexture () { return this._cubeInternal ?? null }

  dispose (options = {}) {
    if (this._disposed) return
    const backendLost = options.backendLost === true || this._isContextLost
    this._disposed = true
    this._advanceLifecycle({ backendLost })
    this._removeContextObservers()
    try { this._cubeInternal?.dispose?.() } catch { /* noop */ }
    const pipeline = this.pipeline
    const backend = this.backend
    this.pipeline = null
    this.backend = null
    try {
      if (typeof pipeline?.dispose === 'function') {
        pipeline.dispose(backendLost ? { backendLost: true } : (options.loseContext ? { loseContext: true } : {}))
      } else if (!backendLost) {
        backend?.destroy?.()
      }
    } catch { /* noop */ }
    if (backendLost && backend) this._invalidatedBackends.add(backend)
    this._destroyInvalidatedBackends()
    this.graph = null
    this._programCamera = null
    this._cameraRefusing = false
    this._fatGraph = null
    this._pendingInitialLoad = null
    this._outputTexture = null
    this._cubeInternal = null
  }
}

export default NoisemakerRenderer
