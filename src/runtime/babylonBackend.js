// babylonBackend.js — a Noisemaker render `Backend` implemented on @babylonjs/core.
//
// This is the ONLY new runtime component in the Babylon port: it satisfies the same
// abstract interface (`shaders/src/runtime/backend.js`) that the reference WebGL2 /
// WebGPU backends satisfy, so the *unchanged* reference `Pipeline` drives it. Every
// GPU operation mirrors `backends/webgl2.js` exactly, translated to Babylon's
// engine abstractions (so it runs on both WebGL2 and — via Babylon's GLSL→WGSL — WebGPU).
//
// Parity-load-bearing rules reproduced from webgl2.js:
//   - ALL 2D textures: NEAREST min/mag, CLAMP_TO_EDGE wrap (surfaces are sampled NEAREST;
//     critical for coord-resampling/warp effects).
//   - Render targets are linear half-float RGBA (rgba16f) by default; no hardware sRGB.
//   - Shader source is used VERBATIM (reference GLSL ES 3.00); the leading `#version` is
//     stripped (Babylon injects its own) and `defines` are forwarded as `#define`s.
//   - Uniform upload order: pass.uniforms first, then state.globalUniforms (skip dupes).
//   - Missing/`none` sampler inputs bind a 1x1 transparent-black texture.
//   - Blend: array [src,dst] → blendFunc; truthy non-array → additive ONE,ONE; else off.

import { Constants } from '@babylonjs/core/Engines/constants.js'
import { EffectWrapper, EffectRenderer } from '@babylonjs/core/Materials/effectRenderer.js'
import { ThinTexture } from '@babylonjs/core/Materials/Textures/thinTexture.js'
import { ShaderLanguage } from '@babylonjs/core/Materials/shaderLanguage.js'
import { FULLSCREEN_VS_WGSL, COPY_FRAGMENT_WGSL, buildBabylonWGSLFragment } from './wgslPrograms.js'
import { Color4 } from '@babylonjs/core/Maths/math.color.js'
import { BabylonFrameExportAdapter } from './babylonFrameExport.js'
import { FrameExportQueue } from './frameExport.js'

// Cumulative RGBA8 upload bytes permitted outside a beginFrame/endFrame pair
// before forcing a synchronous GPU drain. Without a presenting frame, ANGLE
// Metal retains staging buffers for queued texImage2D uploads until the command
// buffer is submitted and retired; flushing every off-frame upload and draining
// past this budget bounds GPU-process memory for any direct caller.
const OFF_FRAME_UPLOAD_DRAIN_BYTES = 64 * 1024 * 1024

// Packed uniform types the reference writes as integers (Backend.SIGNED_UNIFORM /
// UNSIGNED_UNIFORM): every other type packs as little-endian f32.
const SIGNED_UNIFORM_TYPE = /^(?:int|i32|ivec[234]|vec[234](?:i|<i32>))$/
const UNSIGNED_UNIFORM_TYPE = /^(?:uint|u32|uvec[234]|vec[234](?:u|<u32>))$/
const MAT3_UNIFORM_TYPE = /^(?:mat3|mat3x3|mat3x3f|mat3x3<f32>)$/

// Minimal fullscreen vertex. We supply our OWN (instead of Babylon's default "postprocess"
// vertex) because that one declares `uniform vec2 scale;`, which collides with effects that
// have their own `scale` uniform ("Types of uniform 'scale' differ between VERTEX and FRAGMENT
// shaders"). Most effects address pixels via gl_FragCoord, but a few sample a `v_texCoord`
// varying (the reference DEFAULT_VERTEX_SHADER), so we emit it too (= position*0.5+0.5, same as
// the reference; harmless/unused for the others). EffectRenderer binds its fullscreen quad to
// the `position` attribute; gl_FragCoord then spans the bound target identically to the
// reference fullscreen triangle, and v_texCoord spans [0,1] identically.
const FULLSCREEN_VS = '#version 300 es\nprecision highp float;\nin vec2 position;\nout vec2 v_texCoord;\nvoid main(){ v_texCoord = position * 0.5 + 0.5; gl_Position = vec4(position, 0.0, 1.0); }\n'

// One structured diagnostic union for backend shader/compiler failures (port of the
// reference backends' diagnostics.js): every compile/link/missing-source
// failure surfaces as a real `Error` carrying the legacy machine `code`, the
// `backend` ('babylon'), the `stage`, the program id, a `detail` string, the parsed
// compiler `messages`, and the offending `source`. `code`/`detail`/`program`/`source`
// stay enumerable own properties to preserve the legacy thrown-object serialization
// shape. Detail fidelity differs by stage, mirroring upstream f83a427e: missing-source
// keeps the previous message byte-identical; a Babylon compile failure previously
// threw `Shader compile failed (${name}): ${log}` and now carries the RAW compiler
// info-log as `detail`/`message` (the prefix is dropped, matching the reference
// backends' compile diagnostics). No repo consumer matched on the prefixed text.
export class ShaderDiagnostic extends Error {
  constructor (spec) {
    const detail = spec.detail !== undefined && spec.detail !== null ? String(spec.detail) : ''
    super(detail)
    this.name = 'ShaderDiagnostic'
    if (spec.code !== undefined) this.code = spec.code
    this.backend = spec.backend
    this.stage = spec.stage
    this.detail = detail
    this.messages = spec.messages || []
    if (spec.program !== undefined) this.program = spec.program
    if (spec.source !== undefined) this.source = spec.source
  }
}

// Parse a GLSL info log into the structured diagnostic union: `ERROR: 0:LINE:` /
// `WARNING: 0:LINE:` forms become error/warning entries with their line; unprefixed
// driver prose is kept as an info entry so nothing is lost.
export function parseGLSLInfoLog (log) {
  if (typeof log !== 'string' || log.length === 0) return []
  const messages = []
  for (const line of log.split('\n')) {
    if (line.length === 0) continue
    const match = /^(ERROR|WARNING):\s*\d+:(\d+):\s*(.*)$/.exec(line)
    if (match) {
      messages.push({
        severity: match[1].toLowerCase(),
        line: parseInt(match[2], 10),
        column: undefined,
        message: match[3]
      })
    } else {
      messages.push({ severity: 'info', line: undefined, column: undefined, message: line })
    }
  }
  return messages
}

// Capped, queryable collector for structured diagnostics that are RECORDED rather than
// thrown (port of the reference backends' diagnostics.js DiagnosticCollector): the historically-silent unknown-format rgba8 fallback
// and the missing-render-target warnings keep their behavior but surface deduplicated
// structured records on `backend.diagnostics`.
export class DiagnosticCollector {
  constructor (cap = 64) {
    this.cap = cap
    this.records = []
  }

  add (record) {
    this.records.push(record)
    if (this.records.length > this.cap) this.records.shift()
    return record
  }

  clear () {
    this.records.length = 0
  }
}

// rgba8/rgba16f/rgba32f/r8/r16f/r32f → Babylon { type, format } (mirrors webgl2 resolveFormat)
export const KNOWN_FORMATS = new Set(['rgba8', 'rgba16f', 'rgba32f', 'r8', 'r16f', 'r32f'])
// WebGPU spellings of the same formats, which definitions may use (filter/bloom's
// rgba16float, points/buddhabrot's rgba32float); webgl2 resolveFormat accepts them too.
export const FORMAT_ALIASES = {
  rgba8unorm: 'rgba8',
  rgba16float: 'rgba16f',
  rgba32float: 'rgba32f',
  r8unorm: 'r8',
  r16float: 'r16f',
  r32float: 'r32f'
}
function resolveFormat (format) {
  const RGBA = Constants.TEXTUREFORMAT_RGBA
  const RED = Constants.TEXTUREFORMAT_R
  const U8 = Constants.TEXTURETYPE_UNSIGNED_BYTE
  const HF = Constants.TEXTURETYPE_HALF_FLOAT
  const F = Constants.TEXTURETYPE_FLOAT
  const table = {
    rgba8: { type: U8, format: RGBA },
    rgba16f: { type: HF, format: RGBA },
    rgba32f: { type: F, format: RGBA },
    r8: { type: U8, format: RED },
    r16f: { type: HF, format: RED },
    r32f: { type: F, format: RED }
  }
  return table[FORMAT_ALIASES[format] ?? format] || table.rgba8
}

// Full mip chain length for a 2D texture dimension pair (mirrors webgl2 mipLevelCount).
function mipLevelCount (width, height) {
  const maxDim = Math.max(1, Math.floor(width), Math.floor(height))
  return Math.max(1, Math.floor(Math.log2(maxDim)) + 1)
}

// Size (>= 1) of one mip level for a dimension (mirrors webgl2 mipLevelSize).
function mipLevelSize (dim, level) {
  return Math.max(1, Math.floor(dim / Math.pow(2, level)))
}

// Parse `uniform <type> <name>[N];` declarations out of GLSL source so we can declare
// them to Babylon's Effect and dispatch the correct setter by type. (webgl2.js gets this
// from gl.getActiveUniform; we read it from source — same result for our shaders.)
const UNIFORM_RE = /\buniform\s+(?:highp\s+|mediump\s+|lowp\s+)?(\w+)\s+(\w+)\s*(?:\[\s*(\d+)\s*\]\s*)?;/g
export function parseUniforms (source) {
  const uniformTypes = {} // name -> 'float'|'int'|'bool'|'vec2'|...
  const uniformArraySizes = {} // name -> N for `uniform <type> <name>[N];`
  const samplerNames = []
  let m
  UNIFORM_RE.lastIndex = 0
  while ((m = UNIFORM_RE.exec(source)) !== null) {
    const type = m[1]
    const name = m[2]
    const arraySize = m[3] ? Number.parseInt(m[3], 10) : 0
    if (type.startsWith('sampler')) {
      if (!samplerNames.includes(name)) samplerNames.push(name)
    } else {
      uniformTypes[name] = type
      if (arraySize > 0) uniformArraySizes[name] = arraySize
    }
  }
  return { uniformTypes, uniformArraySizes, samplerNames, uniformNames: Object.keys(uniformTypes) }
}

// Guarantee `#version 300 es` is first (+ highp precision) so Babylon takes the GLSL ES3 path
// and skips its ES1->ES3 migration. Shared by fragment and custom vertex (deposit) shaders.
function ensureVersion (src) {
  return '#version 300 es\nprecision highp float;\nprecision highp int;\n' + src.replace(/^[ \t]*#version[^\n]*$/m, '')
}

// parseGlobalName — verbatim from webgl2.js (global_<name> and camelCase global<Name>).
function parseGlobalName (texId) {
  if (typeof texId !== 'string') return null
  if (texId.startsWith('global_')) return texId.replace('global_', '')
  if (texId.startsWith('global') && texId.length > 6) {
    const suffix = texId.slice(6)
    if (/^[A-Z0-9]/.test(suffix)) return suffix.charAt(0).toLowerCase() + suffix.slice(1)
  }
  return null
}

export class BabylonBackend {
  constructor (engine) {
    this.engine = engine
    this.textures = new Map() // id -> { internal, thin, rtw, width, height, format }
    this.programs = new Map() // id -> { wrapper, uniformTypes, samplerSet }
    this.uniformBuffers = new Map()
    this.capabilities = {
      isMobile: false, floatBlend: true, floatLinear: false, colorBufferFloat: true,
      maxDrawBuffers: 8, maxTextureSize: 4096, maxColorBytesPerSample: 64,
      maxStateSize: 2048
    }
    this.effectRenderer = new EffectRenderer(engine)
    this._defaultTexture = null // 1x1 transparent black
    // per-pass binding scratch (read by each program's onApply observable, set right
    // before EffectRenderer.render — synchronous, so no race)
    this._bindPass = null
    this._bindState = null
    this._copyWrapper = null
    this._mipReadFbo = null // lazy — generateMipmaps NEAREST blit-chain FBO pair
    this._mipDrawFbo = null
    this._rawFbos = new Map() // glTex → raw FBO for mipmapped-target pass rendering
    this._frameExportQueues = new Set() // queues this backend owns; destroyed with it
    this._destroyed = false
    this._inFrame = false
    this._offFrameUploadBytes = 0
    // Queryable structured diagnostics for the historically-silent unknown-format
    // fallback and the missing-render-target warnings.
    this.diagnostics = new DiagnosticCollector()
    this._warnedFormatFallbacks = new Set()
    this._warnedMissingRenderTargets = new Set()
  }

  getName () { return 'Babylon' }

  // Record an unknown texture-format rgba8 fallback as a structured diagnostic.
  // The legacy silent fallback is unchanged; the record is deduplicated
  // per format string. An absent format is the default, not a fallback.
  _recordFormatFallback (format) {
    const key = String(format)
    if (this._warnedFormatFallbacks.has(key)) return
    this._warnedFormatFallbacks.add(key)
    this.diagnostics.add({
      code: 'ERR_UNKNOWN_FORMAT_FALLBACK',
      backend: 'babylon',
      stage: 'createTexture',
      format: key,
      fallback: 'rgba8'
    })
  }

  // Record a missing render target (single-output or MRT output texture) as a
  // structured diagnostic. The legacy console warning is unchanged and
  // still fires on every occurrence; the record is deduplicated per
  // kind|output|pass so per-frame rendering cannot grow it unboundedly.
  _recordMissingRenderTarget (kind, outputId, passId) {
    const key = `${kind}|${outputId}|${passId}`
    if (this._warnedMissingRenderTargets.has(key)) return
    this._warnedMissingRenderTargets.add(key)
    this.diagnostics.add({
      code: 'ERR_MISSING_RENDER_TARGET',
      backend: 'babylon',
      stage: 'render',
      kind,
      pass: passId,
      output: outputId
    })
  }

  static isAvailable () { return true }

  createFrameExportQueue (options = {}) {
    if (!this._frameExportQueues) this._frameExportQueues = new Set()
    // A caller can close its queue directly; drop those closed queues so a
    // long-lived backend never accumulates them.
    for (const queue of this._frameExportQueues) {
      if (queue.adapter === null) this._frameExportQueues.delete(queue)
    }
    const queue = new FrameExportQueue(new BabylonFrameExportAdapter(this), options)
    this._frameExportQueues.add(queue)
    return queue
  }

  // Frame export slots own textures, framebuffers, pack buffers and a resolve
  // program outside this.textures/this.programs, so destroy() must close every
  // queue this backend created. A lost context abandons the handles instead of
  // deleting them, exactly like the other raw resources.
  _closeFrameExportQueues (backendLost = false) {
    if (!this._frameExportQueues) return
    const queues = [...this._frameExportQueues]
    this._frameExportQueues.clear()
    for (const queue of queues) {
      try {
        queue.close(backendLost ? { backendLost: true } : undefined)
      } catch {
        // Preserve backend destruction: the queue already dropped its slots.
      }
    }
  }

  async init () {
    // Raw WebGL2 context for the GPGPU paths (MRT FBOs + points/billboards draws) that don't
    // map onto Babylon's high-level draw API. Babylon still owns resource creation + shader
    // compile; these are the same operations webgl2.js does, on the same context.
    // A WebGPU engine has no raw GL context: the backend drives it through Babylon's engine
    // abstractions only. The fullscreen-pass path (createRenderTargetTexture, EffectWrapper
    // compiles, EffectRenderer draws, engine readback) is engine-agnostic; the raw-GL paths
    // fail fast with a clear diagnostic when a WebGPU engine reaches them.
    this.gl = this.engine._gl || null
    if (this.gl) {
      this._detectCapabilities()
      this._emptyVAO = this.gl.createVertexArray() // no attributes — points draws use gl_VertexID
    } else {
      this._detectWebGPUCapabilities()
    }
    this._mrtFbos = new Map() // cacheKey -> WebGLFramebuffer
    // 1x1 transparent-black default (matches webgl2 defaultTexture for unbound/none inputs).
    const internal = this.engine.createRawTexture(
      new Uint8Array([0, 0, 0, 0]), 1, 1, Constants.TEXTUREFORMAT_RGBA,
      false, false, Constants.TEXTURE_NEAREST_SAMPLINGMODE, null, Constants.TEXTURETYPE_UNSIGNED_BYTE
    )
    internal.wrapU = Constants.TEXTURE_CLAMP_ADDRESSMODE
    internal.wrapV = Constants.TEXTURE_CLAMP_ADDRESSMODE
    this._defaultTexture = new ThinTexture(internal)
    // Pre-compile the blit/copy program so synchronous blit passes never no-op on a
    // not-yet-ready effect (EffectRenderer.render silently skips an unready effect).
    this._copyWrapper = this._buildCopyWrapper()
    await this._whenReady(this._copyWrapper, this._copyWrapper.fragmentShader, this._copyWrapper.name)
  }

  _detectCapabilities () {
    const gl = this.gl
    this.capabilities.maxDrawBuffers = gl.getParameter(gl.MAX_DRAW_BUFFERS)
    this.capabilities.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE)
    this.capabilities.maxColorBytesPerSample = this._probeColorBytesPerSample()
  }

  // WebGPU capability discovery: the adapter limits carry the same three numbers the GL
  // probe measures (draw-buffer count, max texture size, per-sample colour bytes).
  _detectWebGPUCapabilities () {
    this._isWebGPU = true
    // A WebGPU host must supply the port's GLSL→WGSL compiler instances up front.
    // With no explicit options Babylon loads its glslang/twgsl WASM from the Babylon
    // CDN — a third-party load, which this port never performs. Fail fast instead.
    const opts = this.engine._glslangOptions ?? this.engine._options?.glslangOptions
    if (!opts || (!opts.glslang && !(opts.jsPath && opts.wasmPath))) {
      throw new Error('BabylonBackend: a WebGPU engine must be created with same-origin glslangOptions and twgslOptions (the Babylon CDN default is not loaded)')
    }
    const limits = this.engine._device?.limits
    if (!limits) throw new Error('BabylonBackend: engine has neither a raw WebGL2 context nor a WebGPU device')
    this.capabilities.maxDrawBuffers = limits.maxColorAttachments
    this.capabilities.maxTextureSize = limits.maxTextureDimension2D
    this.capabilities.maxColorBytesPerSample = limits.maxColorAttachmentBytesPerSample
  }

  _probeColorBytesPerSample () {
    const gl = this.gl
    const combos = [
      [64, [gl.RGBA32F, gl.RGBA32F, gl.RGBA32F, gl.RGBA32F]],
      [48, [gl.RGBA32F, gl.RGBA32F, gl.RGBA32F]],
      [40, [gl.RGBA32F, gl.RGBA32F, gl.RGBA16F]],
      [32, [gl.RGBA32F, gl.RGBA16F, gl.RGBA16F]]
    ]
    let budget = 16
    const drawFramebuffer = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)
    const readFramebuffer = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)
    const fbo = gl.createFramebuffer()
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    try {
      for (const [bytes, formats] of combos) {
        if (formats.length > this.capabilities.maxDrawBuffers) continue
        const textures = []
        let complete = false
        try {
          const attachments = []
          for (let i = 0; i < formats.length; i++) {
            const texture = gl.createTexture()
            gl.bindTexture(gl.TEXTURE_2D, texture)
            const internalFormat = formats[i]
            const type = internalFormat === gl.RGBA32F ? gl.FLOAT : gl.HALF_FLOAT
            gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, 2, 2, 0, gl.RGBA, type, null)
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, texture, 0)
            textures.push(texture)
            attachments.push(gl.COLOR_ATTACHMENT0 + i)
          }
          gl.drawBuffers(attachments)
          complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE
        } finally {
          for (let i = 0; i < textures.length; i++) {
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, null, 0)
            gl.deleteTexture(textures[i])
          }
        }
        if (complete) {
          budget = bytes
          break
        }
      }
    } finally {
      gl.bindTexture(gl.TEXTURE_2D, null)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawFramebuffer)
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFramebuffer)
      gl.deleteFramebuffer(fbo)
      while (gl.getError() !== gl.NO_ERROR) { /* drain probe errors */ }
      this.engine.wipeCaches(true)
    }
    return budget
  }

  // ---- textures --------------------------------------------------------------

  // Format resolution with a structured fallback record: unknown formats
  // keep the historical silent rgba8 fallback (no new rejection of previously
  // accepted input) but surface a deduplicated structured diagnostic instead of
  // pure silence. An absent format is the default, not a fallback.
  _resolveFormat (format) {
    if (format !== undefined && format !== null && !KNOWN_FORMATS.has(FORMAT_ALIASES[format] ?? format)) {
      this._recordFormatFallback(format)
    }
    return resolveFormat(format)
  }

  createTexture (id, spec) {
    const fmt = this._resolveFormat(spec.format)
    const width = spec.width
    const height = spec.height
    // Every graph texture is a renderable, NEAREST/CLAMP, linear half-float-by-default RGBA
    // target (surfaces, node intermediates, temps). We always make it a render target so it
    // can be both written and sampled.
    // Opt-in mip chain (webgl2.js `spec.mipmaps`): allocate EVERY level up front — sampling an
    // unallocated chain returns black and the per-level blits in generateMipmaps() would run
    // against incomplete framebuffers — then sample with mag NEAREST / min LINEAR_MIPMAP_LINEAR.
    const mipmaps = spec.mipmaps === true
    const mipLevels = mipmaps ? mipLevelCount(width, height) : 1
    const rtw = this.engine.createRenderTargetTexture({ width, height }, {
      // generateMipMaps stays false at creation: Babylon's own gl.generateMipmap() is invalid for
      // non-filterable float formats (the default rgba16f) and would not fill the chain with the
      // frame's level-0 contents anyway — the chain is allocated here and filled by the NEAREST
      // blits in generateMipmaps() (mirrors webgl2.js createTexture).
      generateMipMaps: false,
      generateDepthBuffer: false,
      generateStencilBuffer: false,
      type: fmt.type,
      format: fmt.format,
      samplingMode: Constants.TEXTURE_NEAREST_SAMPLINGMODE,
      noColorAttachment: false
    })
    const internal = rtw.texture
    internal.wrapU = Constants.TEXTURE_CLAMP_ADDRESSMODE
    internal.wrapV = Constants.TEXTURE_CLAMP_ADDRESSMODE
    if (mipLevels > 1) {
      if (this._isWebGPU) throw new Error('BabylonBackend.createTexture: mipmapped render targets require a raw WebGL2 context')
      this._allocateMipChain(internal, width, height, fmt, mipLevels)
    }
    const thin = new ThinTexture(internal)
    const rec = {
      internal,
      thin,
      rtw,
      width,
      height,
      format: spec.format,
      handle: thin,
      mipmaps: mipLevels > 1,
      mipLevels,
      persistent: !!spec.persistent
    }
    if (this.textures.has(id)) this.destroyTexture(id)
    this.textures.set(id, rec)
    // Initialize to transparent black (webgl2 clears new render FBOs).
    this._clearRtw(rtw, width, height)
    return rec
  }

  // webgl2.js createTexture mip-chain branch: allocate levels 1..n-1 on the internal GL
  // texture (Babylon only ever allocates level 0 for an RTT with generateMipMaps:false), then
  // move the sampler to mag NEAREST / min LINEAR_MIPMAP_LINEAR WITHOUT gl.generateMipmap()
  // (invalid for non-filterable float formats — the chain is filled by the NEAREST blits in
  // generateMipmaps()). Mirrors the reference's up-front texImage2D chain + texParameter pair.
  _allocateMipChain (internal, width, height, fmt, mipLevels) {
    const gl = this.gl
    const glTex = internal._hardwareTexture?.underlyingResource || null
    if (!glTex) throw new Error('BabylonBackend.createTexture: mip chain allocation could not resolve the internal GL texture')
    // The sized internal format Babylon itself used for level 0 — same helper, same args.
    const internalFormat = this.engine._getRGBABufferInternalSizedFormat(fmt.type, fmt.format)
    const glFormat = typeof this.engine._getInternalFormat === 'function' && fmt.format != null
      ? this.engine._getInternalFormat(fmt.format)
      : (fmt.format === Constants.TEXTUREFORMAT_R ? gl.RED : gl.RGBA)
    // Babylon texture-type enum → GL type enum (the texImage2D chain speaks raw GL).
    const glType = this.engine._getWebGLTextureType(fmt.type)
    const readBinding = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)
    const drawBinding = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)
    try {
      gl.bindTexture(gl.TEXTURE_2D, glTex)
      for (let level = 1; level < mipLevels; level++) {
        gl.texImage2D(gl.TEXTURE_2D, level, internalFormat, mipLevelSize(width, level), mipLevelSize(height, level), 0, glFormat, glType, null)
      }
      internal.generateMipMaps = true
      // mag NEAREST + min LINEAR_MIPMAP_LINEAR (=TEXTURE_NEAREST_LINEAR_MIPLINEAR); the
      // explicit generateMipMaps=false arg skips Babylon's own gl.generateMipmap() call.
      this.engine.updateTextureSamplingMode(Constants.TEXTURE_NEAREST_LINEAR_MIPLINEAR, internal, false)
    } finally {
      gl.bindTexture(gl.TEXTURE_2D, null)
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readBinding)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawBinding)
      this.engine.resetTextureCache?.()
    }
  }

  // webgl2.js generateMipmaps: regenerate the mip chain of mipmapped 2D textures from level 0
  // via a NEAREST blit chain between adjacent levels (works for every renderable format,
  // including non-filterable floats where gl.generateMipmap() is invalid — it is NOT used here).
  // Called by the reference Pipeline after each frame's passes for every `mipmaps: true`
  // texture; textures without a mip chain are skipped. Babylon FBO bindings are saved/restored
  // so the engine's cached GL state stays consistent across the raw blits.
  generateMipmaps (ids) {
    const gl = this.gl
    if (!gl || !ids || !ids.length) return
    if (!this._mipReadFbo) {
      this._mipReadFbo = gl.createFramebuffer()
      this._mipDrawFbo = gl.createFramebuffer()
    }
    const readBinding = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)
    const drawBinding = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)
    try {
      for (const id of ids) {
        const rec = this.textures.get(id)
        if (!rec || !rec.mipmaps || rec.is3D) continue
        const glTex = this._glTexOf(rec)
        if (!glTex) continue
        const { width, height, mipLevels } = rec
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this._mipReadFbo)
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this._mipDrawFbo)
        for (let level = 1; level < mipLevels; level++) {
          gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, glTex, level - 1)
          gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, glTex, level)
          gl.blitFramebuffer(
            0, 0, mipLevelSize(width, level - 1), mipLevelSize(height, level - 1),
            0, 0, mipLevelSize(width, level), mipLevelSize(height, level),
            gl.COLOR_BUFFER_BIT,
            gl.NEAREST
          )
        }
      }
    } finally {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readBinding)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawBinding)
    }
  }

  createTexture3D (id, spec) {
    // Real GPU 3D textures (Pipeline `spec.is3D`/`spec.depth`). NOT used by any shipped effect:
    // the synth3d/filter3d/render3d/renderLit3d/cubemap "volumes" are 2D ATLASES (e.g. 64×4096 =
    // 64 slices of 64²) the Pipeline allocates via the normal createTexture path and shaders read
    // with texelFetch(volumeCache, ivec2(x, y + z*volSize)). The whole 3D-raymarch + cubemap chain
    // is byte-identical without this. Left throwing as a guard; implement only if an is3D effect lands.
    throw new Error('BabylonBackend.createTexture3D not implemented (no shipped effect uses a real 3D texture; 3D volumes are 2D atlases)')
  }

  // Raw CPU->GPU data upload (webgl2.js `uploadDataTexture`): used by the engine's external-state
  // path ONLY for synth/roll's MIDI note grid (`this.backend.uploadDataTexture('midiNoteGrid',
  // noteGrid|emptyNoteGrid, 128, 16)`, called every frame whether or not a live MIDI source is
  // attached — the empty grid is the no-input fallback, same as media/text's default textures).
  // Mirrors the reference: create (or recreate, if the size changed) an RGBA32F NEAREST/CLAMP
  // texture on first call, texSubImage2D-update it on every call after. Reuses createTexture so
  // the result is a normal `this.textures` record any later sampler-input lookup already finds.
  uploadDataTexture (id, data, width, height) {
    const gl = this.gl
    if (this._isWebGPU && !gl) throw new Error('BabylonBackend.uploadDataTexture: CPU data uploads require a raw WebGL2 context (WebGPU engine)')
    let rec = this.textures.get(id)
    if (!rec || rec.width !== width || rec.height !== height) {
      rec = this.createTexture(id, { width, height, format: 'rgba32f' })
    }
    const glTex = this._glTexOf(rec)
    try {
      gl.bindTexture(gl.TEXTURE_2D, glTex)
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.FLOAT, data)
    } finally {
      gl.bindTexture(gl.TEXTURE_2D, null)
      this.engine.resetTextureCache?.()
    }
  }

  // Host mesh-surface upload (webgl2.js `uploadMeshData`): used by meshLoader's host OBJ-load
  // path (`CanvasRenderer.loadOBJFrom*` parses/packs host geometry and calls
  // `backend.uploadMeshData(meshId, positionData, normalData, uvData, width, height, vertexCount)`).
  // The three mesh textures are plain NEAREST/CLAMP float textures (positions/normals RGBA32F,
  // uvs RGBA16F) — mirrors webgl2.js `_uploadMeshTexture` exactly: create (or recreate on size
  // change) via the backend's own createTexture so the record is a normal sampler-lookup record,
  // then texSubImage2D the packed Float32Array in.
  _uploadMeshTexture (texId, data, width, height, format) {
    const gl = this.gl
    if (this._isWebGPU && !gl) throw new Error('BabylonBackend._uploadMeshTexture: CPU data uploads require a raw WebGL2 context (WebGPU engine)')
    let rec = this.textures.get(texId)
    if (!rec || rec.width !== width || rec.height !== height) {
      rec = this.createTexture(texId, { width, height, format })
      this.engine.resetTextureCache?.()
    }
    const glTex = this._glTexOf(rec)
    try {
      gl.bindTexture(gl.TEXTURE_2D, glTex)
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.FLOAT, data)
    } finally {
      gl.bindTexture(gl.TEXTURE_2D, null)
    }
  }

  uploadMeshData (meshId, positionData, normalData, uvData, width, height, vertexCount) {
    const posId = `global_${meshId}_positions`
    const normId = `global_${meshId}_normals`
    const uvId = `global_${meshId}_uvs`
    this._uploadMeshTexture(posId, positionData, width, height, 'rgba32f')
    this._uploadMeshTexture(normId, normalData, width, height, 'rgba32f')
    this._uploadMeshTexture(uvId, uvData, width, height, 'rgba16f')
    return { success: true, vertexCount }
  }

  // External media texture upload (webgl2.js `updateTextureFromSource`): used by media input
  // effects (camera/video content, asyncInit updateTexture, VideoFrame).
  // Supports VideoFrame, HTMLVideoElement, HTMLImageElement, HTMLCanvasElement/OffscreenCanvas, ImageBitmap.
  // Borrowed VideoFrames are submitted synchronously; frames requiring display-size scaling are
  // rejected because native WebGL uploads visible pixels without scaling.
  updateTextureFromSource (id, source, options = {}) {
    const gl = this.gl
    if (!gl) return { width: 0, height: 0 }
    let rec = this.textures.get(id)

    const flipY = options.flipY !== false

    // Get source dimensions
    let width, height
    try {
      if (typeof VideoFrame === 'function' && source instanceof VideoFrame) {
        width = source.displayWidth
        height = source.displayHeight
        const rect = source.visibleRect
        const rotated = source.rotation === 90 || source.rotation === 270
        if (!rect || width !== (rotated ? rect.height : rect.width) ||
            height !== (rotated ? rect.width : rect.height)) {
          return { width: 0, height: 0 }
        }
      } else if (typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement) {
        width = source.videoWidth
        height = source.videoHeight
      } else if (typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement) {
        width = source.naturalWidth || source.width
        height = source.naturalHeight || source.height
      } else if (
        (typeof HTMLCanvasElement !== 'undefined' && source instanceof HTMLCanvasElement) ||
        (typeof OffscreenCanvas !== 'undefined' && source instanceof OffscreenCanvas) ||
        (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap)
      ) {
        width = source.width
        height = source.height
      } else {
        console.warn(`[BabylonBackend] Unknown source type for ${id}`)
        return { width: 0, height: 0 }
      }
    } catch {
      return { width: 0, height: 0 }
    }

    if (width === 0 || height === 0) {
      return { width: 0, height: 0 }
    }

    // Create texture if it doesn't exist or if dimensions changed
    let glTex
    if (!rec || rec.width !== width || rec.height !== height) {
      if (rec) {
        this.destroyTexture(id)
      }

      const internal = this.engine.createRawTexture(
        null, width, height, Constants.TEXTUREFORMAT_RGBA,
        false, false, Constants.TEXTURE_BILINEAR_SAMPLINGMODE, null, Constants.TEXTURETYPE_UNSIGNED_BYTE
      )
      internal.wrapU = Constants.TEXTURE_CLAMP_ADDRESSMODE
      internal.wrapV = Constants.TEXTURE_CLAMP_ADDRESSMODE
      const thin = new ThinTexture(internal)

      rec = {
        internal,
        thin,
        width,
        height,
        format: 'rgba8',
        handle: thin,
        isExternal: true
      }
      this.textures.set(id, rec)

      glTex = this._glTexOf(rec)
      if (glTex) {
        gl.bindTexture(gl.TEXTURE_2D, glTex)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      }
    } else {
      glTex = this._glTexOf(rec)
      if (glTex) {
        gl.bindTexture(gl.TEXTURE_2D, glTex)
      }
    }

    if (!glTex) return { width: 0, height: 0 }

    try {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flipY)
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        source
      )
    } finally {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
      gl.bindTexture(gl.TEXTURE_2D, null)
      this.engine.resetTextureCache?.()
    }

    if (!this._inFrame) {
      this._offFrameUploadBytes += width * height * 4
      if (this._offFrameUploadBytes >= OFF_FRAME_UPLOAD_DRAIN_BYTES) {
        this._offFrameUploadBytes = 0
        if (typeof gl.finish === 'function') gl.finish()
        else if (typeof gl.flush === 'function') gl.flush()
      } else if (typeof gl.flush === 'function') {
        gl.flush()
      }
    }

    return { width, height }
  }

  destroyTexture (id, { abandonRawResources = false } = {}) {
    const rec = this.textures.get(id)
    if (!rec) return
    const glTex = this._glTexOf(rec)
    if (glTex && this._rawFbos?.has(glTex)) {
      const fbo = this._rawFbos.get(glTex)
      this._rawFbos.delete(glTex)
      if (!abandonRawResources) {
        try { this.gl?.deleteFramebuffer?.(fbo) } catch { /* noop */ }
      }
    }
    try { rec.thin?.dispose?.() } catch { /* noop */ }
    try { rec.rtw?.dispose?.() } catch { /* noop */ }
    try { rec.internal?.dispose?.() } catch { /* noop */ }
    this.textures.delete(id)
  }

  clearTexture (id) {
    const rec = this.textures.get(id)
    if (rec) this._clearRtw(rec.rtw, rec.width, rec.height)
  }

  _clearRtw (rtw, width, height) {
    const engine = this.engine
    engine.bindFramebuffer(rtw, 0, undefined, undefined, true)
    engine.clear(new Color4(0, 0, 0, 0), true, false, false)
    engine.unBindFramebuffer(rtw, true)
  }

  copyTexture (srcId, dstId) {
    const src = this.textures.get(srcId)
    const dst = this.textures.get(dstId)
    if (!src || !dst) return
    const scale = [src.width / dst.width, src.height / dst.height]
    this._bindPass = {
      __copySrc: src.thin,
      // webgl2.js blitFramebuffer NEAREST rule, expressed as a level-0 texelFetch: dst pixel d
      // (gl_FragCoord = d + 0.5) reads src texel floor(d_fragCoord * src/dst). Level-0 texelFetch
      // is filter-independent — a mipmapped source must NOT be sampled through the
      // LINEAR_MIPMAP_LINEAR chain on a resize copy (the reference blit reads level 0).
      __copyScale: scale
    }
    this.engine.setAlphaMode(Constants.ALPHA_DISABLE)
    if (this._isWebGPU && !this.gl) {
      // WebGPU: no raw framebuffers. Render through EffectRenderer — the texelFetch copy reads
      // level 0 through gl_FragCoord, so the same-size renderFrame output copy is identical
      // (same constraint and message as the _executeBlit WebGPU branch).
      if (scale[0] !== 1 || scale[1] !== 1) {
        throw new Error('BabylonBackend: WebGPU blits are same-size only')
      }
      this.effectRenderer.render(this._copyWrapper, dst.rtw)
    } else {
      this._renderToTextureTarget(dst, { wrapper: this._copyWrapper, uniformTypes: {}, samplerSet: new Set(['src']), hasCustomVertex: false })
    }
    this._bindPass = null
  }

  _buildCopyWrapper () {
    if (this._isWebGPU && !this.gl) {
      // WGSL twin of the GLSL copy: gl_FragCoord texelFetch at level 0 with the
      // src/dst ratio, expressed through Babylon's WGSL dialect (textureLoad keeps
      // the read filter-independent, as the GLSL texelFetch does).
      const w = new EffectWrapper({
        engine: this.engine,
        name: 'nm_copy',
        useShaderStore: false,
        useAsPostProcess: false,
        allowEmptySourceTexture: true,
        shaderLanguage: ShaderLanguage.WGSL,
        vertexShader: FULLSCREEN_VS_WGSL,
        samplerNames: [],
        uniformNames: ['uScale'],
        fragmentShader: COPY_FRAGMENT_WGSL
      })
      w.onApplyObservable.add(() => {
        if (this._bindPass) {
          if (this._bindPass.__copySrc) w.effect.setTexture('src', this._bindPass.__copySrc)
          const scale = this._bindPass.__copyScale || [1, 1]
          w.effect.setFloat2('uScale', scale[0], scale[1])
        }
      })
      return w
    }
    // gl_FragCoord texelFetch copy at level 0 with the src/dst ratio — the exact
    // webgl2.js blitFramebuffer NEAREST mapping for 1:1 AND size-changing copies
    // (persistent-texture preservation through resize); filter-independent, so a
    // mipmapped source is never blended through its chain.
    // MUST carry `#version 300 es` or Babylon runs its ES1->ES3 migration and the effect never compiles.
    const w = new EffectWrapper({
      engine: this.engine,
      name: 'nm_copy',
      useShaderStore: false,
      useAsPostProcess: false,
      allowEmptySourceTexture: true,
      shaderLanguage: ShaderLanguage.GLSL,
      vertexShader: FULLSCREEN_VS,
      samplerNames: ['src'],
      uniformNames: ['uScale'],
      fragmentShader: '#version 300 es\nprecision highp float;\nuniform sampler2D src;\nin vec2 v_texCoord;\nuniform vec2 uScale;\nout vec4 fragColor;\nvoid main(){\n  fragColor = texelFetch(src, ivec2(floor(gl_FragCoord.xy * uScale)), 0);\n}\n'
    })
    w.onApplyObservable.add(() => {
      if (this._bindPass) {
        if (this._bindPass.__copySrc) w.effect.setTexture('src', this._bindPass.__copySrc)
        const scale = this._bindPass.__copyScale || [1, 1]
        w.effect.setFloat2('uScale', scale[0], scale[1])
      }
    })
    return w
  }

  // ---- programs --------------------------------------------------------------

  /**
   * Delete a compiled program that no graph renders with.
   * @param {object} program - An entry of this.programs
   */
  releaseProgram (program) {
    if (program?.wrapper) program.wrapper.dispose?.()
    // Mirrors webgl2.js releaseProgram: a released program's UBO buffers die with it
    // (and leave this.uniformBuffers, so destroy() never deletes them twice).
    const gl = this.gl
    if (gl && Array.isArray(program?.uniformBlocks)) {
      for (const block of program.uniformBlocks) {
        if (!block?.buffer) continue
        gl.deleteBuffer(block.buffer)
        for (const [key, buf] of this.uniformBuffers) {
          if (buf === block.buffer) { this.uniformBuffers.delete(key); break }
        }
        block.buffer = null
      }
    }
  }

  async compileProgram (id, spec) {
    // The reference `blit` program samples a `v_texCoord` varying emitted by the reference
    // fullscreen vertex; Babylon's EffectRenderer uses its own vertex (vUV), so that varying
    // would be unbound. We render blit passes via _executeBlit (a gl_FragCoord/texelFetch
    // copy — parity-equivalent for a same-size NEAREST blit), so skip compiling it here.
    if (id === 'blit') return null

    const rawWGSL = this._isWebGPU && !this.gl
    // On a WebGPU engine the port compiles WGSL natively (Babylon's WGSL processor):
    // no glslang/twgsl transpiler is involved — the pinned dependency's bundled pair is
    // broken, and its CDN fallback is a third-party load.
    const rawSource = rawWGSL ? spec.wgsl : (spec.source || spec.glsl || spec.fragment)
    if (!rawSource) {
      throw new ShaderDiagnostic({
        code: rawWGSL ? 'ERR_NO_WGSL_SOURCE' : 'ERR_SHADER_MISSING',
        backend: 'babylon',
        stage: 'missing-source',
        program: id,
        detail: rawWGSL
          ? `No WGSL shader source found for program '${id}'.`
          : `Shader source missing for program '${id}'.`
      })
    }
    if (rawWGSL) {
      return this._compileWGSLProgram(id, spec, rawSource)
    }
    // ensureVersion(): `#version 300 es` must be first so Babylon takes the GLSL ES3 path and
    // skips its ES1->ES3 migration (which mangles ES3 source + injects a conflicting glFragColor).
    const cleaned = ensureVersion(rawSource)
    // Points/agent deposit passes ship a custom vertex (texture-fetch + gl_VertexID); all other
    // passes use the shared fullscreen vertex.
    const hasCustomVertex = !!spec.vertex
    const vsource = hasCustomVertex ? ensureVersion(spec.vertex) : FULLSCREEN_VS
    // Uniforms/samplers may live in EITHER stage (a deposit vertex declares xyzTex/resolution).
    const fu = parseUniforms(cleaned)
    const vu = parseUniforms(vsource)
    const uniformTypes = { ...vu.uniformTypes, ...fu.uniformTypes }
    const uniformArraySizes = { ...vu.uniformArraySizes, ...fu.uniformArraySizes }
    const samplerNames = [...new Set([...vu.samplerNames, ...fu.samplerNames])]
    const uniformNames = Object.keys(uniformTypes)
    const defines = spec.defines && Object.keys(spec.defines).length
      ? Object.entries(spec.defines).map(([k, v]) => `#define ${k} ${v}`)
      : null

    const wrapper = new EffectWrapper({
      engine: this.engine,
      name: id,
      useShaderStore: false,
      useAsPostProcess: false,
      allowEmptySourceTexture: true,
      shaderLanguage: ShaderLanguage.GLSL,
      vertexShader: vsource,
      fragmentShader: cleaned,
      uniformNames,
      samplerNames,
      defines
    })

    // spec.uniformLayout: the std140 packing for effects whose GLSL declares a
    // `layout(std140) uniform` block (only synth/remap ships one in WebGL2). Stored here;
    // the block(s) are extracted lazily on first draw (see _bindUniformBlocks). The ~31 other
    // effects that carry a uniformLayout use plain uniforms in their WebGL2 GLSL (the layout is
    // WGSL/fallback metadata) → ACTIVE_UNIFORM_BLOCKS === 0 → the bind is a no-op for them.
    const rec = { wrapper, uniformTypes, uniformArraySizes, samplerSet: new Set(samplerNames), hasCustomVertex, uniformLayout: spec.uniformLayout || null }
    try {
      // Bind inputs + uniforms at draw time (onApply fires after enableEffect, before draw).
      wrapper.onApplyObservable.add(() => {
        if (!this._bindPass || this._bindPass.__copySrc) return
        this._bindInputs(this._bindPass, rec, wrapper.effect, this._bindState)
        this._bindUniforms(this._bindPass, rec, wrapper.effect, this._bindState)
        this._bindUniformBlocks(this._bindPass, rec, this._bindState)
        // webgl2.js viewport precedence: a pass rendering into a texture target uses the
        // TARGET's full size unless the pass carries an authored viewport — a viewport or
        // clear:true pass renders through _renderToTextureTarget, not this EffectRenderer path.
      })

      await this._whenReady(wrapper, cleaned, id)
    } catch (error) {
      try {
        wrapper.dispose?.()
      } catch {
        // Preserve the original compilation or timeout error.
      }
      throw error
    }
    // GAP-096: compileProgram releases the record it overwrites on the same
    // id, unless the pipeline holds it in _retainedPrograms during replacement.
    const previous = this.programs.get(id)
    this.programs.set(id, rec)
    if (previous && previous !== rec && !this._retainedPrograms?.has(previous)) {
      this.releaseProgram(previous)
    }
    return rec
  }

  // WebGPU program compile: transform the effect bundle's raw WGSL into Babylon's
  // WGSL dialect and hand it to an EffectWrapper with ShaderLanguage.WGSL, so the
  // engine compiles it natively (no glslang/twgsl transpilation step).
  async _compileWGSLProgram (id, spec, rawWGSLSource) {
    const built = buildBabylonWGSLFragment(rawWGSLSource, spec.uniformLayout || null)
    if (!built || built.unsupported) {
      throw new ShaderDiagnostic({
        code: 'ERR_WGSL_TRANSFORM',
        backend: 'babylon',
        stage: 'compile',
        program: id,
        detail: built?.unsupported === 'dynamic-packed-uniform-access'
          ? `WGSL source for program '${id}' keeps packed uniform accesses the transform cannot name (dynamic indices are not supported on the Babylon WebGPU path).`
          : `WGSL source for program '${id}' does not match the raw shape the port's compiler emits.`
      })
    }
    // Babylon's Effect carries defines as a "#define NAME VALUE" STRING on every
    // shader language (this.defines.split) — for WGSL its processor parses those
    // lines into preProcessors and emits `const NAME = value;`.
    const defines = spec.defines && Object.keys(spec.defines).length
      ? Object.entries(spec.defines).map(([k, v]) => `#define ${k} ${v}`).join('\n')
      : null
    const wrapper = new EffectWrapper({
      engine: this.engine,
      name: id,
      useShaderStore: false,
      useAsPostProcess: false,
      allowEmptySourceTexture: true,
      shaderLanguage: ShaderLanguage.WGSL,
      vertexShader: FULLSCREEN_VS_WGSL,
      fragmentShader: built.fragment,
      uniformNames: built.uniformNames,
      samplerNames: built.samplerNames,
      defines
    })
    const rec = { wrapper, uniformTypes: built.uniformTypes, uniformArraySizes: {}, samplerSet: new Set(built.samplerNames), hasCustomVertex: false, uniformLayout: spec.uniformLayout || null }
    // Bind inputs + uniforms at draw time (onApply fires after enableEffect, before draw).
    // No _bindUniformBlocks: the WGSL uniforms live in Babylon's automatic uniform buffer.
    wrapper.onApplyObservable.add(() => {
      if (!this._bindPass || this._bindPass.__copySrc) return
      this._bindInputs(this._bindPass, rec, wrapper.effect, this._bindState)
      this._bindUniforms(this._bindPass, rec, wrapper.effect, this._bindState)
    })
    await this._whenReady(wrapper, built.fragment, id)
    const previous = this.programs.get(id)
    this.programs.set(id, rec)
    if (previous && previous !== rec && !this._retainedPrograms?.has(previous)) {
      this.releaseProgram(previous)
    }
    return rec
  }

  _whenReady (wrapper, source, programId) {
    // Runs in the browser (Date/setTimeout available). Babylon may compile via
    // KHR_parallel_shader_compile (async), so poll isReady() yielding to the event loop.
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + 30000
      const tick = () => {
        const eff = wrapper.effect
        if (eff && eff.isReady && eff.isReady()) return resolve()
        const err = eff && typeof eff.getCompilationError === 'function' ? eff.getCompilationError() : null
        if (err) {
          // Structured diagnostic union: the legacy detail string stays
          // byte-identical; parsed compiler messages + the offending source ride along.
          const detail = typeof err === 'string' ? err : String(err && err.message ? err.message : err)
          return reject(new ShaderDiagnostic({
            code: 'ERR_SHADER_COMPILE',
            backend: 'babylon',
            stage: 'compile',
            program: programId,
            detail,
            messages: parseGLSLInfoLog(detail),
            source
          }))
        }
        if (Date.now() > deadline) return reject(new Error(`Shader compile timeout (${wrapper.name})`))
        setTimeout(tick, 2)
      }
      tick()
    })
  }

  _resolvePassViewportBox (pass) {
    if (!pass) return null
    const vp = pass.viewportResolved || pass.viewport
    if (!vp) return null
    const x = vp.x ?? 0
    const y = vp.y ?? 0
    const w = vp.w ?? vp.width
    const h = vp.h ?? vp.height
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h)) {
      return { x, y, w, h }
    }
    return null
  }

  // ---- pass execution --------------------------------------------------------

  executePass (pass, state) {
    const effectivePass = (pass.storageTextures || (pass.outputs && pass.outputs.outputBuffer))
      ? this._convertComputeToRender(pass)
      : pass

    if (effectivePass.program === 'blit') {
      return this._executeBlit(effectivePass, state)
    }

    const prog = this.programs.get(effectivePass.program)
    if (!prog) {
      throw { code: 'ERR_PROGRAM_NOT_FOUND', pass: effectivePass.id, program: effectivePass.program }
    }

    const outputKeys = Object.keys(effectivePass.outputs || {})
    const isMRT = effectivePass.drawBuffers > 1 || outputKeys.length > 1
    const dm = effectivePass.drawMode

    // GPGPU scatter draws (agent deposit): custom vertex + gl_VertexID + empty VAO.
    if (dm === 'points' || dm === 'billboards') return this._executePoints(effectivePass, prog, state, dm)
    // Mesh raster (triangles, depth+cull, gl_VertexID geometry fetch) — render/meshRender. Checked
    // before MRT: a triangles pass is single-output here, but keep the order explicit.
    if (dm === 'triangles') return this._executeTriangles(effectivePass, prog, state)
    // Multiple render targets (agent state / 3D volume precompute): fullscreen into N attachments.
    if (isMRT) return this._executeMRT(effectivePass, prog, state, outputKeys)

    // Single-output fullscreen (the proven 2D path).
    const outputId = this._resolveOutputId(effectivePass.outputs?.color ?? Object.values(effectivePass.outputs || {})[0], state)
    const outRec = this.textures.get(outputId)
    if (!outRec) { console.warn(`[BabylonBackend] output texture not found: ${outputId} (pass ${effectivePass.id})`); this._recordMissingRenderTarget('fbo', outputId, effectivePass.id); return }
    this._setBlend(effectivePass.blend)
    this._bindPass = effectivePass
    this._bindState = state
    const viewport = this._resolvePassViewportBox(effectivePass)
    if (viewport || effectivePass.clear) {
      // Set viewport: honor authored pass viewport (pipeline-resolved numbers
      // take precedence over a raw spec) for both texture outputs and screen,
      // falling back to target texture dimensions or the drawing buffer.
      this._renderToTextureTarget(outRec, prog, { viewport, clear: !!effectivePass.clear })
    } else if (outRec.mipmaps) {
      // A mipmapped output must not be rendered through EffectRenderer: the RTT unbind fires
      // Babylon's auto-mipgen (gl.generateMipmap on the float chain — invalid/different from
      // the reference). Raw FBO + full-size viewport + Babylon-managed draw instead.
      this._renderToTextureTarget(outRec, prog)
    } else {
      this.effectRenderer.render(prog.wrapper, outRec.rtw)
    }
    this._bindPass = null
    this._bindState = null
    this.engine.setAlphaMode(Constants.ALPHA_DISABLE)
  }

  // Render into a texture target through a RAW FBO (Babylon-managed draw, raw framebuffer
  // binding). Used for every pass whose target is a mipmapped texture: EffectRenderer's RTT
  // unbind would trigger Babylon's generateMipmap auto-fill, which neither the reference
  // (NEAREST blit chain after the frame) nor this port uses. The full-size viewport is set
  // explicitly because no Babylon RTT binding runs (webgl2.js viewportTex precedence).
  _renderToTextureTarget (outRec, prog, opts = {}) {
    if (this._isWebGPU) throw new Error('BabylonBackend: pass-level viewports, clears and mipmapped render targets require a raw WebGL2 context (WebGPU engine)')
    if (!this._rawFbos) this._rawFbos = new Map()
    const gl = this.gl
    const glTex = this._glTexOf(outRec)
    if (!gl || !glTex) { throw new Error(`BabylonBackend: raw render target unavailable (${outRec.id || 'unknown'})`) }
    let fbo = this._rawFbos.get(glTex)
    if (!fbo) {
      fbo = gl.createFramebuffer()
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, glTex, 0)
      this._rawFbos.set(glTex, fbo)
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    }
    // Set viewport: honor authored pass viewport (pipeline-resolved numbers
    // take precedence over a raw spec) for both texture outputs and screen,
    // falling back to target texture dimensions or the drawing buffer.
    gl.viewport(0, 0, outRec.width, outRec.height)
    if (opts.viewport) gl.viewport(opts.viewport.x, opts.viewport.y, opts.viewport.w, opts.viewport.h)
    // Clear bound colour attachments to transparent black when requested,
    // matching WebGPU's render-pass colour loadOp for both effect and scene passes.
    if (opts.clear) {
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
    }
    this._drawFullscreenInto(prog, this._bindPass, this._bindState)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    this.engine.wipeCaches(true)
  }

  // global_<name> output resolves to the current write buffer; non-global ids pass through.
  _resolveOutputId (rawId, state) {
    const g = parseGlobalName(rawId)
    if (g && state.writeSurfaces && state.writeSurfaces[g]) return state.writeSurfaces[g]
    return rawId
  }

  _glTexOf (rec) { return rec?.internal?._hardwareTexture?.underlyingResource || null }

  // MRT: fullscreen draw into N color attachments (agent state writes / 3D volume precompute).
  // Mirrors webgl2 createMRTFBO + the MRT executePass branch; attachment index = output key order.
  _executeMRT (pass, prog, state, outputKeys) {
    if (this._isWebGPU) throw new Error('BabylonBackend: multi-render-target passes require a raw WebGL2 context (WebGPU engine)')
    const gl = this.gl
    const texes = []
    const ids = []
    let viewportRec = null
    for (const key of outputKeys) {
      const id = this._resolveOutputId(pass.outputs[key], state)
      const rec = this.textures.get(id)
      ids.push(id)
      if (rec) { texes.push(this._glTexOf(rec)); if (!viewportRec) viewportRec = rec } else { this._recordMissingRenderTarget('mrt', id, pass.id) }
    }
    if (!texes.length || texes.some(t => !t)) { console.warn(`[BabylonBackend] MRT ${pass.id}: missing output texture`); return }

    const cacheKey = `${pass.id}:${ids.join(',')}`
    let fbo = this._mrtFbos.get(cacheKey)
    if (!fbo) {
      fbo = gl.createFramebuffer()
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
      const bufs = []
      for (let i = 0; i < texes.length; i++) { gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, texes[i], 0); bufs.push(gl.COLOR_ATTACHMENT0 + i) }
      gl.drawBuffers(bufs)
      this._mrtFbos.set(cacheKey, fbo)
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
      // Reattach (write buffers ping-pong each frame, so the cached FBO's attachments rotate).
      const bufs = []
      for (let i = 0; i < texes.length; i++) { gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, texes[i], 0); bufs.push(gl.COLOR_ATTACHMENT0 + i) }
      gl.drawBuffers(bufs)
    }
    // Set viewport (honoring authored pass viewport when declared, else first
    // output texture).
    const viewport = this._resolvePassViewportBox(pass)
    if (viewport) gl.viewport(viewport.x, viewport.y, viewport.w, viewport.h)
    else gl.viewport(0, 0, viewportRec.width, viewportRec.height)
    // Clear bound colour attachments to transparent black when requested,
    // matching WebGPU's render-pass colour loadOp for both effect and scene passes.
    if (pass.clear) {
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
    }
    this._setBlend(pass.blend)
    this._drawFullscreenInto(prog, pass, state)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    this.engine.setAlphaMode(Constants.ALPHA_DISABLE)
    this.engine.wipeCaches(true)
  }

  // Draw the fullscreen quad with prog's effect into the currently-bound framebuffer.
  // Mirrors EffectRenderer.render: enableEffect THEN notify onApplyObservable (EffectRenderer
  // fires it explicitly; without this the raw-FBO path would never bind samplers/uniforms).
  _drawFullscreenInto (prog, pass, state) {
    const effect = prog.wrapper.effect
    this.engine.enableEffect(prog.wrapper.drawWrapper)
    if (prog.wrapper.onApplyObservable) prog.wrapper.onApplyObservable.notifyObservers({})
    this._bindInputs(pass, prog, effect, state)
    this._bindUniforms(pass, prog, effect, state)
    this._bindUniformBlocks(pass, prog, state)
    this.effectRenderer.bindBuffers(effect)
    this.effectRenderer.draw()
  }

  // points/billboards deposit: enable the custom-vertex effect, bind the single accumulator
  // target + additive blend, and draw `count` vertices with no buffers (gl_VertexID drives it).
  _executePoints (pass, prog, state, drawMode) {
    if (this._isWebGPU) throw new Error('BabylonBackend: points/billboards deposit draws require a raw WebGL2 context (WebGPU engine)')
    const gl = this.gl
    const outputId = this._resolveOutputId(pass.outputs?.color ?? Object.values(pass.outputs || {})[0], state)
    const outRec = this.textures.get(outputId)
    if (!outRec) { console.warn(`[BabylonBackend] points ${pass.id}: no output ${outputId}`); this._recordMissingRenderTarget('fbo', outputId, pass.id); return }
    const count = this._pointCount(pass, state)
    const viewport = this._resolvePassViewportBox(pass)
    this.engine.bindFramebuffer(outRec.rtw) // bind FBO + viewport (full target size)
    // Set viewport: honor authored pass viewport (pipeline-resolved numbers
    // take precedence over a raw spec) for both texture outputs and screen,
    // falling back to target texture dimensions or the drawing buffer.
    if (viewport) gl.viewport(viewport.x, viewport.y, viewport.w, viewport.h)
    // Clear bound colour attachments to transparent black when requested,
    // matching WebGPU's render-pass colour loadOp for both effect and scene passes.
    if (pass.clear) {
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
    }
    if (!count) {
      this.engine.unBindFramebuffer(outRec.rtw)
      this.engine.wipeCaches(true) // resync Babylon's cached GL state after the raw clear
      return
    }
    const effect = prog.wrapper.effect
    this.engine.enableEffect(prog.wrapper.drawWrapper)
    this._bindInputs(pass, prog, effect, state)
    this._bindUniforms(pass, prog, effect, state)
    // Set blend with RAW gl, EXACTLY like webgl2.js — additive deposit MUST be blendFunc(ONE,ONE).
    // Babylon's setAlphaMode(ALPHA_ADD) is (SRC_ALPHA, ONE), which scales each deposit by its own
    // alpha and crushes the HDR trail accumulation (dim/low-contrast output). Raw gl is safe here
    // because the points draw is a raw gl.drawArrays (not a Babylon-managed draw).
    this._setBlendRaw(pass.blend)
    gl.bindVertexArray(this._emptyVAO)
    gl.drawArrays(drawMode === 'billboards' ? gl.TRIANGLES : gl.POINTS, 0, drawMode === 'billboards' ? count * 6 : count)
    gl.bindVertexArray(null)
    gl.disable(gl.BLEND)
    this.engine.unBindFramebuffer(outRec.rtw)
    this.engine.wipeCaches(true) // resync Babylon's cached GL state after the raw draw
  }

  // Raw-GL blend setup matching webgl2.js executePass: array → blendFunc(src,dst); truthy → additive
  // ONE,ONE; falsy → off. (FUNC_ADD equation.)
  _setBlendRaw (blend) {
    const gl = this.gl
    if (!blend) { gl.disable(gl.BLEND); return }
    gl.enable(gl.BLEND)
    gl.blendEquation(gl.FUNC_ADD)
    if (Array.isArray(blend)) gl.blendFunc(this._blendFactorGL(blend[0]), this._blendFactorGL(blend[1]))
    else gl.blendFunc(gl.ONE, gl.ONE)
  }

  _blendFactorGL (f) {
    // GL blend factor enum values (the same numbers the `gl` constants carry — the engine's
    // alphaState stores raw numbers), so blend factors resolve without a raw context.
    if (typeof f === 'number') return f
    const m = {
      zero: 0, one: 1, ZERO: 0, ONE: 1,
      src: 0x0300, 'src-color': 0x0300, SRC_COLOR: 0x0300,
      'one-minus-src': 0x0301, ONE_MINUS_SRC_COLOR: 0x0301,
      dst: 0x0306, 'dst-color': 0x0306, DST_COLOR: 0x0306,
      'one-minus-dst': 0x0307, ONE_MINUS_DST_COLOR: 0x0307,
      'src-alpha': 0x0302, SRC_ALPHA: 0x0302,
      'one-minus-src-alpha': 0x0303, ONE_MINUS_SRC_ALPHA: 0x0303,
      'dst-alpha': 0x0304, DST_ALPHA: 0x0304,
      'one-minus-dst-alpha': 0x0305, ONE_MINUS_DST_ALPHA: 0x0305
    }
    return m[f] ?? 1
  }

  // count: number, or 'auto'/'screen'/'input' → texel count of the agent state texture (xyzTex).
  _pointCount (pass, state) {
    let count = pass.count ?? 1000
    if (count === 'auto' || count === 'screen' || count === 'input') {
      const stateId = pass.inputs?.xyzTex || pass.inputs?.inputTex
      const g = parseGlobalName(stateId)
      const rec = g ? (state.surfaces?.[g] || this.textures.get(this._resolveOutputId(stateId, state))) : this.textures.get(stateId)
      const w = rec?.width; const h = rec?.height
      count = (w && h) ? w * h : 0
    }
    return Math.max(0, count | 0)
  }

  // Mesh triangle raster (render/meshRender): a custom vertex (gl_VertexID + texelFetch of the
  // mesh position/normal textures) draws `count` vertices with depth-test + back-face cull into
  // a single output, exactly like the webgl2.js `drawMode:'triangles'` branch. Geometry lives in
  // the mesh surfaces (global_mesh0_positions/normals); with no host-loaded OBJ those are zeroed,
  // so every triangle is degenerate and the output is just the prior clear (matches the reference's
  // empty-mesh render). meshLoader declares `externalMesh` — external geometry, like media's
  // externalTexture — so this path is correct-if-fed; the parity corpus does not exercise geometry.
  _executeTriangles (pass, prog, state) {
    if (this._isWebGPU) throw new Error('BabylonBackend: mesh raster (triangles) draws require a raw WebGL2 context (WebGPU engine)')
    const gl = this.gl
    const outputId = this._resolveOutputId(pass.outputs?.color ?? pass.outputs?.fragColor ?? Object.values(pass.outputs || {})[0], state)
    const outRec = this.textures.get(outputId)
    if (!outRec) { console.warn(`[BabylonBackend] triangles ${pass.id}: no output ${outputId}`); this._recordMissingRenderTarget('fbo', outputId, pass.id); return }
    const count = this._triCount(pass, state)
    this.engine.bindFramebuffer(outRec.rtw) // bind FBO + viewport (full target size)
    // Set viewport: honor authored pass viewport (pipeline-resolved numbers
    // take precedence over a raw spec) for both texture outputs and screen,
    // falling back to target texture dimensions or the drawing buffer.
    const viewport = this._resolvePassViewportBox(pass)
    if (viewport) gl.viewport(viewport.x, viewport.y, viewport.w, viewport.h)
    // Clear bound colour attachments to transparent black when requested,
    // matching WebGPU's render-pass colour loadOp for both effect and scene passes.
    if (pass.clear) {
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
    }
    this._ensureDepthBuffer(outRec) // attach a DEPTH_COMPONENT24 renderbuffer to the bound FBO
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true)
    const scenePass = state?.scenePasses === true
    const cullMode = scenePass ? pass.cullMode : 'back'
    if (cullMode === 'none') gl.disable(gl.CULL_FACE)
    else {
      gl.enable(gl.CULL_FACE); gl.frontFace(gl.CCW)
      gl.cullFace(cullMode === 'front' ? gl.FRONT : gl.BACK)
    }
    if (!scenePass || pass.clear !== false) gl.clear(gl.DEPTH_BUFFER_BIT)
    const effect = prog.wrapper.effect
    this.engine.enableEffect(prog.wrapper.drawWrapper)
    this._bindInputs(pass, prog, effect, state)
    this._bindUniforms(pass, prog, effect, state)
    this._setBlendRaw(pass.blend) // meshRender uses blend:false → BLEND disabled
    gl.bindVertexArray(this._emptyVAO)
    gl.drawArrays(gl.TRIANGLES, 0, count)
    gl.bindVertexArray(null)
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND)
    this.engine.unBindFramebuffer(outRec.rtw)
    this.engine.wipeCaches(true) // resync Babylon's cached GL state after the raw draw
  }

  // A depth renderbuffer for the mesh pass. Babylon's render targets are created without depth
  // (generateDepthBuffer:false); attach our own to the currently-bound FBO, cached by size and
  // reattached (Babylon's RTW FBO is stable per target, but reattach is cheap + safe). The
  // attachment is harmless to later fullscreen 2D passes — they run with DEPTH_TEST disabled.
  _ensureDepthBuffer (outRec) {
    const gl = this.gl
    if (!this._depthRBs) this._depthRBs = new Map()
    const key = `${outRec.width}x${outRec.height}`
    let rb = this._depthRBs.get(key)
    if (!rb) { rb = gl.createRenderbuffer(); this._depthRBs.set(key, rb) }
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb)
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, outRec.width, outRec.height)
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb)
    gl.bindRenderbuffer(gl.RENDERBUFFER, null)
  }

  // Mesh vertex count: number, or 'input'/'auto'/'screen' → texel count of the mesh position texture
  // (one vertex per texel). countUniform reads the live count from a uniform. Mirrors webgl2.js.
  _triCount (pass, state) {
    let count = pass.count || 3
    if (pass.countUniform) {
      let v = pass.uniforms?.[pass.countUniform]
      if (v === undefined) v = state?.globalUniforms?.[pass.countUniform]
      if (typeof v === 'number' && v > 0) count = v
    }
    if (count === 'input' || count === 'auto' || count === 'screen') {
      const meshId = pass.inputs?.meshPositions || pass.inputs?.inputTex
      // Same scoped→unscoped chain fallback as input binding (webgl2.js:1220).
      const rec = (meshId && this.textures.get(meshId)) ||
        (meshId && this.textures.get(String(meshId).replace(/_chain_\d+$/, ''))) ||
        state?.surfaces?.[parseGlobalName(meshId)]
      const w = rec?.width; const h = rec?.height
      count = (w && h) ? w * h : 3
    }
    return Math.max(0, count | 0)
  }

  _executeBlit (pass, state) {
    // Internal copy pass (program:'blit'): inputs.src -> outputs.color (a surface).
    let outputId = pass.outputs?.color || Object.values(pass.outputs || {})[0]
    const gname = parseGlobalName(outputId)
    if (gname && state.writeSurfaces && state.writeSurfaces[gname]) outputId = state.writeSurfaces[gname]
    const dst = this.textures.get(outputId)
    if (!dst) return
    const srcThin = this._resolveInput(pass.inputs?.src, state)
    this.engine.setAlphaMode(Constants.ALPHA_DISABLE)
    if (!this._isWebGPU || this.gl) {
      this._bindPass = { __copySrc: srcThin, __copyScale: [1, 1] }
      this._renderToTextureTarget(dst, { wrapper: this._copyWrapper, uniformTypes: {}, samplerSet: new Set(['src']), hasCustomVertex: false })
      this._bindPass = null
      return
    }
    // WebGPU: no raw framebuffers. Same-size blits render through EffectRenderer — the
    // texelFetch copy reads level 0 through gl_FragCoord, so a 1:1 copy is identical.
    const size = srcThin.getSize?.() ?? {}
    if (!size.width || size.width !== dst.width || size.height !== dst.height) {
      throw new Error('BabylonBackend: WebGPU blits are same-size only')
    }
    this._bindPass = { __copySrc: srcThin, __copyScale: [1, 1] }
    this.effectRenderer.render(this._copyWrapper, dst.rtw)
    this._bindPass = null
  }

  _convertComputeToRender (pass) {
    const renderPass = { ...pass, type: 'render' }
    if (pass.storageTextures) {
      renderPass.outputs = {}
      for (const [k, texId] of Object.entries(pass.storageTextures)) renderPass.outputs[k] = texId
    }
    if (pass.outputs && Object.keys(pass.outputs).length > 0) {
      renderPass.outputs = {}
      for (const [k, texId] of Object.entries(pass.outputs)) {
        renderPass.outputs[k === 'outputBuffer' ? 'color' : k] = texId
      }
    }
    if (!renderPass.outputs || Object.keys(renderPass.outputs).length === 0) {
      renderPass.outputs = { color: 'outputTex' }
    }
    return renderPass
  }

  _resolveInput (texId, state) {
    if (texId == null || texId === 'none') return this._defaultTexture
    const gname = parseGlobalName(texId)
    if (gname) {
      let rec = this.textures.get(texId) // scoped id first (e.g. global_mesh0_positions_chain_0)
      if (rec) return rec.thin
      // Chain-scope fallback (mirrors webgl2.bindTextures): the expander adds `_chain_N` suffixes,
      // but externally/host-uploaded shared resources (mesh geometry) are stored under the
      // unscoped base id (global_mesh0_positions). Strip the suffix and retry.
      const unscoped = texId.replace(/_chain_\d+$/, '')
      if (unscoped !== texId) { rec = this.textures.get(unscoped); if (rec) return rec.thin }
      const surf = state.surfaces?.[gname]
      if (surf && surf.thin) return surf.thin
      if (surf && surf.handle) return surf.handle
      return this._defaultTexture
    }
    const rec = this.textures.get(texId)
    return rec ? rec.thin : this._defaultTexture
  }

  _bindInputs (pass, prog, effect, state) {
    if (!pass.inputs) return
    for (const [samplerName, texId] of Object.entries(pass.inputs)) {
      if (!prog.samplerSet.has(samplerName)) continue
      effect.setTexture(samplerName, this._resolveInput(texId, state))
    }
  }

  _bindUniforms (pass, prog, effect, state) {
    const types = prog.uniformTypes
    const arraySizes = prog.uniformArraySizes
    if (pass.uniforms) {
      for (const name in pass.uniforms) {
        if (!(name in types)) continue
        const v = pass.uniforms[name]
        if (v === undefined || v === null) continue
        this._setUniform(effect, name, types[name], v, arraySizes ? arraySizes[name] : 0)
      }
    }
    if (state && state.globalUniforms) {
      for (const name in state.globalUniforms) {
        if (pass.uniforms && name in pass.uniforms) continue
        if (!(name in types)) continue
        const v = state.globalUniforms[name]
        if (v === undefined || v === null) continue
        this._setUniform(effect, name, types[name], v, arraySizes ? arraySizes[name] : 0)
      }
    }
  }

  _setUniform (effect, name, type, value, arraySize = 0) {
    switch (type) {
      case 'float':
        if (arraySize > 0 || this._isVectorValue(value)) {
          effect.setArray(name, this._isVectorValue(value) ? (Array.isArray(value) ? value : new Float32Array(value)) : [value])
        } else {
          effect.setFloat(name, Array.isArray(value) ? value[0] : value)
        }
        break
      case 'int':
        effect.setInt(name, typeof value === 'boolean' ? (value ? 1 : 0) : (value | 0))
        break
      case 'bool':
        effect.setBool(name, typeof value === 'boolean' ? value : !!value)
        break
      case 'vec2': {
        const a = this._isVectorValue(value) ? value : [value, value]
        effect.setFloat2(name, a[0] ?? 0, a[1] ?? 0)
        break
      }
      case 'vec3': {
        const a = this._isVectorValue(value) ? value : [value, value, value]
        effect.setFloat3(name, a[0] ?? 0, a[1] ?? 0, a[2] ?? 0)
        break
      }
      case 'vec4': {
        const a = this._isVectorValue(value) ? value : [value, value, value, value]
        effect.setFloat4(name, a[0] ?? 0, a[1] ?? 0, a[2] ?? 0, a[3] ?? 1)
        break
      }
      case 'mat3':
        // Babylon's setMatrix3x3 wants a Float32Array(9); the reference supplies plain arrays
        // (e.g. cubeBasis = CUBE_FACE_BASES[face], the per-face camera basis in renderCubemap()).
        effect.setMatrix3x3(name, value instanceof Float32Array ? value : new Float32Array(value))
        break
      case 'mat4':
        effect.setMatrix(name, value instanceof Float32Array ? value : new Float32Array(value))
        break
      default:
        // ivecN / uintN / etc. — fall back to float-ish; extend as needed.
        if (this._isVectorValue(value)) effect.setArray(name, Array.isArray(value) ? value : new Float32Array(value))
        else effect.setFloat(name, value)
    }
  }

  _isVectorValue (value) {
    return Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView))
  }

  // ---- std140 uniform blocks (UBO) -------------------------------------------
  // Only synth/remap declares a `layout(std140) uniform RemapUniforms { vec4 data[267]; }` block
  // (its 8-zone polygon-router config — 267 vec4 slots — is too large for individual uniforms).
  // The reference uploads it via a packed UBO (webgl2.js extractUniformBlocks + bindUniformBlocks +
  // packUniformsWithLayout); we mirror that on the raw GL context exactly, so the bytes are identical.
  // Lazily extract on first draw: the program is current (enableEffect just ran), so we can query its
  // active blocks. No-op when the program has no std140 block (every effect except remap).

  _bindUniformBlocks (pass, prog, state) {
    if (!prog.uniformLayout) return
    const gl = this.gl
    if (prog.uniformBlocks === undefined) prog.uniformBlocks = this._extractUniformBlocks(prog.uniformLayout)
    if (!prog.uniformBlocks.length) return
    const merged = this._mergeBlockUniforms(pass, state)
    for (const block of prog.uniformBlocks) {
      const data = this._packUniformsWithLayout(merged, block.layoutArray, block.size)
      gl.bindBuffer(gl.UNIFORM_BUFFER, block.buffer)
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, data)
      gl.bindBufferBase(gl.UNIFORM_BUFFER, block.bindingPoint, block.buffer)
    }
    gl.bindBuffer(gl.UNIFORM_BUFFER, null)
  }

  _extractUniformBlocks (layout) {
    const gl = this.gl
    const program = gl.getParameter(gl.CURRENT_PROGRAM)
    const blocks = []
    if (!program) return blocks
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORM_BLOCKS)
    if (!count) return blocks
    const layoutArray = this._normalizeLayout(layout)
    const layoutSize = this._layoutBytes(layoutArray)
    for (let i = 0; i < count; i++) {
      const name = gl.getActiveUniformBlockName(program, i)
      if (!name) continue
      const declaredSize = gl.getActiveUniformBlockParameter(program, i, gl.UNIFORM_BLOCK_DATA_SIZE)
      const size = Math.max(declaredSize, layoutSize)
      const bindingPoint = blocks.length
      const buffer = gl.createBuffer()
      gl.bindBuffer(gl.UNIFORM_BUFFER, buffer)
      gl.bufferData(gl.UNIFORM_BUFFER, size, gl.DYNAMIC_DRAW)
      gl.bindBuffer(gl.UNIFORM_BUFFER, null)
      gl.uniformBlockBinding(program, i, bindingPoint)
      this.uniformBuffers.set(`${name}#${this.uniformBuffers.size}`, buffer)
      blocks.push({ name, index: i, bindingPoint, buffer, size, layoutArray })
    }
    return blocks
  }

  _normalizeLayout (layout) {
    if (Array.isArray(layout)) return layout
    const out = []
    for (const [name, spec] of Object.entries(layout || {})) {
      if (!spec) continue
      if (Number.isFinite(spec.offset)) out.push({ name, offset: spec.offset, type: spec.type, size: spec.size, components: spec.components })
      else out.push({ name, slot: spec.slot, components: spec.components, type: spec.type })
    }
    return out
  }

  _layoutBytes (layoutArray) {
    let maxSlot = -1
    let maxEnd = 0
    for (const entry of layoutArray || []) {
      if (!entry) continue
      if (Number.isFinite(entry.slot)) maxSlot = Math.max(maxSlot, entry.slot)
      else if (Number.isFinite(entry.offset) && entry.offset >= 0) {
        maxEnd = Math.max(maxEnd, entry.offset + this._byteEntryBytes(entry))
      }
    }
    // A byte layout rounds its extent up to a 16-byte boundary (webgl2.getPackedUniformLayoutSize
    // → Backend._byteLayoutSize); slot layouts already end on one.
    return Math.max(maxSlot >= 0 ? (maxSlot + 1) * 16 : 0, maxEnd > 0 ? Math.ceil(maxEnd / 16) * 16 : 0)
  }

  _byteEntryBytes (entry) {
    if (Number.isFinite(entry.size) && entry.size > 0) return entry.size
    if (Number.isFinite(entry.components) && entry.components > 0) return entry.components * 4
    return 4
  }

  _isByteLayoutEntry (entry) {
    return !Number.isFinite(entry.slot) && Number.isFinite(entry.offset) && entry.offset >= 0
  }

  // pass.uniforms override state.globalUniforms (same precedence as webgl2.bindUniformBlocks).
  _mergeBlockUniforms (pass, state) {
    const merged = {}
    if (state && state.globalUniforms) {
      for (const k in state.globalUniforms) { const v = state.globalUniforms[k]; if (v !== undefined) merged[k] = v }
    }
    if (pass && pass.uniforms) {
      for (const k in pass.uniforms) { const v = pass.uniforms[k]; if (v !== undefined) merged[k] = v }
    }
    return merged
  }

  _resolveBlockAlias (name, uniforms) {
    if (uniforms[name] !== undefined) return uniforms[name]
    if (name === 'width' && uniforms.resolution) return uniforms.resolution[0]
    if (name === 'height' && uniforms.resolution) return uniforms.resolution[1]
    if (name === 'channels') return 4.0
    return undefined
  }

  // std140 pack: each entry's first component lands at slot*16 + componentOffset, consecutive
  // floats follow (little-endian). Byte-for-byte identical to webgl2.packUniformsWithLayout.
  _packUniformsWithLayout (uniforms, layoutArray, minSize = 0) {
    const entries = layoutArray || []
    const bufferSize = Math.max(minSize, this._layoutBytes(entries), 16)
    if (!this._packedBuffer || bufferSize > this._packedBuffer.byteLength) {
      this._packedBuffer = new ArrayBuffer(bufferSize)
      this._packedView = new DataView(this._packedBuffer)
      this._packedBytes = new Uint8Array(this._packedBuffer)
    }
    const view = this._packedView
    this._packedBytes.fill(0, 0, bufferSize)
    const co = { x: 0, y: 4, z: 8, w: 12 }
    const writePacked = (offset, rawValue, entryType) => {
      if (offset < 0 || offset + 4 > bufferSize) return
      const numeric = typeof rawValue === 'boolean' ? (rawValue ? 1 : 0) : rawValue
      if (typeof numeric !== 'number' || !Number.isFinite(numeric)) return
      const type = String(entryType || '').toLowerCase()
      if (SIGNED_UNIFORM_TYPE.test(type)) view.setInt32(offset, Math.round(numeric), true)
      else if (UNSIGNED_UNIFORM_TYPE.test(type)) view.setUint32(offset, Math.round(numeric), true)
      else view.setFloat32(offset, numeric, true)
    }
    for (const entry of entries) {
      if (!entry) continue
      const value = this._resolveBlockAlias(entry.name, uniforms)
      if (value === undefined || value === null) continue
      if (this._isByteLayoutEntry(entry)) {
        // Same capacity rules as Backend._writeByteUniforms: an entry's declared components cap
        // the write, a mat3 stored in 12 slots pads each column, and a non-vector value fills
        // only the entry's first component.
        const vector = this._isVectorValue(value)
        if (!vector && typeof value !== 'number' && typeof value !== 'boolean') continue
        const capacity = Math.floor(this._byteEntryBytes(entry) / 4)
        const components = Number.isFinite(entry.components) && entry.components > 0 ? entry.components : capacity
        const count = Math.min(components, capacity, vector ? value.length : 1)
        const type = String(entry.type || '').toLowerCase()
        const padColumns = vector && value.length === 9 && capacity === 12 && MAT3_UNIFORM_TYPE.test(type)
        for (let i = 0; i < count; i++) {
          const at = entry.offset + (padColumns ? i + Math.floor(i / 3) : i) * 4
          writePacked(at, vector ? value[i] : value, entry.type)
        }
        continue
      }
      if (!Number.isFinite(entry.slot)) continue
      const components = typeof entry.components === 'string' ? entry.components : ''
      if (!components.length) continue
      const slotOffset = entry.slot * 16
      if (components.length === 1) {
        const offset = slotOffset + (co[components] ?? 0)
        if (typeof value === 'boolean') view.setFloat32(offset, value ? 1.0 : 0.0, true)
        else if (typeof value === 'number') view.setFloat32(offset, value, true)
      } else {
        const offset = slotOffset + (co[components[0]] ?? 0)
        if (this._isVectorValue(value)) {
          for (let i = 0; i < Math.min(value.length, components.length); i++) view.setFloat32(offset + i * 4, value[i], true)
        } else if (typeof value === 'number') {
          view.setFloat32(offset, value, true)
        }
      }
    }
    return this._packedBytes.subarray(0, bufferSize)
  }

  _setBlend (blend) {
    this.engine.setAlphaMode(this._resolveAlphaMode(blend))
    if (!blend) return
    // GL blend enum values (ONE=1, FUNC_ADD=0x8006) — the engine's alphaState stores raw
    // numbers, so blend setup is identical with or without a raw WebGL2 context.
    const [src, dst] = Array.isArray(blend)
      ? blend.map(factor => this._blendFactorGL(factor)) : [1, 1]
    // Babylon applies its cached state when drawing. Set both colour and alpha
    // factors there so EffectRenderer preserves the upstream blendFunc contract.
    this.engine.alphaState.setAlphaBlendFunctionParameters(src, dst, src, dst)
    this.engine.alphaState.setAlphaEquationParameters(0x8006, 0x8006)
  }

  _resolveAlphaMode (blend) {
    if (!blend) return Constants.ALPHA_DISABLE
    if (!Array.isArray(blend)) return Constants.ALPHA_ONEONE
    const norm = (factor) => typeof factor === 'string' ? factor.toLowerCase().replace(/_/g, '-') : factor
    const src = norm(blend[0])
    const dst = norm(blend[1])
    if (src === 'one' && dst === 'one') return Constants.ALPHA_ONEONE
    if (src === 'one' && dst === 'one-minus-src-alpha') return Constants.ALPHA_PREMULTIPLIED
    if (src === 'src-alpha' && dst === 'one-minus-src-alpha') return Constants.ALPHA_COMBINE
    return Constants.ALPHA_ONEONE
  }

  // ---- frame lifecycle / present / readback ----------------------------------

  beginFrame () {
    this._inFrame = true
    this._offFrameUploadBytes = 0
    // Surfaces persist; EffectRenderer does not auto-clear.
  }

  endFrame () {
    this._inFrame = false
    this._offFrameUploadBytes = 0
    // The engine flushes on readback.
  }

  abortFrame () {
    this._inFrame = false
    this._offFrameUploadBytes = 0
  }

  present (textureId) {
    // Offscreen parity reads surfaces directly; on-screen presentation is a P4 concern.
    // A no-op here keeps the reference Pipeline's present step harmless.
  }

  _readGrayscale (rec, out, type) {
    const gl = this.gl
    const { width, height } = rec
    const previousFramebuffer = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)
    const previousBuffer = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING)
    const packSettings = [[gl.PACK_ALIGNMENT, 1], [gl.PACK_ROW_LENGTH, 0], [gl.PACK_SKIP_ROWS, 0], [gl.PACK_SKIP_PIXELS, 0]]
    const previousPackSettings = packSettings.map(([setting]) => gl.getParameter(setting))
    const framebuffer = gl.createFramebuffer()
    if (!framebuffer) throw new Error('Unable to allocate a readback framebuffer')

    try {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, framebuffer)
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this._glTexOf(rec), 0)
      if (gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error('Single-channel readback framebuffer is incomplete')
      }
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
      for (const [setting, value] of packSettings) gl.pixelStorei(setting, value)

      // Use the driver's native RED read when it supports the numeric type.
      // An RGBA transfer still carries the sole attachment channel in red.
      const isFloat = type !== Constants.TEXTURETYPE_UNSIGNED_BYTE
      const readType = isFloat ? gl.FLOAT : gl.UNSIGNED_BYTE
      const readRed = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_FORMAT) === gl.RED &&
        gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_TYPE) === readType
      const stride = readRed ? 1 : 4
      const length = width * height * stride
      const raw = isFloat ? new Float32Array(length) : new Uint8Array(length)
      gl.readPixels(0, 0, width, height, readRed ? gl.RED : gl.RGBA, readType, raw)
      for (let i = 0, j = 0; i < raw.length; i += stride, j += 4) {
        const gray = isFloat ? Math.max(0, Math.min(255, Math.round(raw[i] * 255))) : raw[i]
        out[j] = out[j + 1] = out[j + 2] = gray
        out[j + 3] = 255
      }
    } finally {
      for (const [index, [setting]] of packSettings.entries()) gl.pixelStorei(setting, previousPackSettings[index])
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, previousBuffer)
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, previousFramebuffer)
      gl.deleteFramebuffer(framebuffer)
    }
  }

  async _readSingleChannel (rec, out, type) {
    if (this.gl) {
      this._readGrayscale(rec, out, type)
      return
    }
    const { internal, width, height } = rec
    const raw = await this.engine._readTexturePixels(internal, width, height, -1, 0, null, true, false, 0, 0)
    const pixels = width * height
    for (let i = 0; i < pixels && i < raw.length; i++) {
      const value = raw instanceof Float32Array
        ? Math.max(0, Math.min(255, Math.round(raw[i] * 255)))
        : raw[i]
      const j = i * 4
      out[j] = out[j + 1] = out[j + 2] = value
      out[j + 3] = 255
    }
  }

  // Mirrors webgl2.readPixels: returns top-down RGBA8 (0..255). Half-float values are
  // quantized with round(v*255), exactly like the reference golden readback.
  async readPixels (textureId) {
    const rec = this.textures.get(textureId)
    if (!rec) throw new Error(`Texture ${textureId} not found`)
    const { internal, width, height } = rec
    const out = new Uint8Array(width * height * 4)
    const { format, type } = resolveFormat(rec.format)
    if (format === Constants.TEXTUREFORMAT_R) {
      await this._readSingleChannel(rec, out, type)
    } else {
      const raw = await this.engine._readTexturePixels(internal, width, height, -1, 0, null, true, false, 0, 0)
      if (raw instanceof Float32Array) {
        for (let i = 0; i < out.length; i++) {
          out[i] = Math.max(0, Math.min(255, Math.round(raw[i] * 255)))
        }
      } else {
        out.set(raw.subarray(0, out.length))
      }
    }
    if (this.gl) {
      // WebGL2 readback is bottom-up; flip rows to top-down to match the golden orientation.
      const flipped = new Uint8Array(width * height * 4)
      const rowBytes = width * 4
      for (let y = 0; y < height; y++) {
        flipped.set(out.subarray((height - 1 - y) * rowBytes, (height - y) * rowBytes), y * rowBytes)
      }
      return { width, height, data: flipped }
    }
    // WebGPU copy readback is already top-down.
    return { width, height, data: out }
  }

  destroy (options = {}) {
    if (this._destroyed) return
    this._destroyed = true
    this._inFrame = false
    this._offFrameUploadBytes = 0
    const { skipTextures = false, abandonRawResources = false } = options

    this._closeFrameExportQueues(abandonRawResources)

    if (!skipTextures) {
      for (const id of [...this.textures.keys()]) this.destroyTexture(id, { abandonRawResources })
    }
    this.textures.clear()

    const disposedPrograms = new Set()
    for (const program of this.programs.values()) {
      if (disposedPrograms.has(program)) continue
      disposedPrograms.add(program)
      try { program.wrapper?.dispose?.() } catch { /* noop */ }
    }
    this.programs.clear()
    if (this._retainedPrograms) {
      for (const program of this._retainedPrograms) {
        if (disposedPrograms.has(program)) continue
        disposedPrograms.add(program)
        try { program.wrapper?.dispose?.() } catch { /* noop */ }
      }
      this._retainedPrograms = null
    }
    try { this._copyWrapper?.dispose?.() } catch { /* noop */ }
    try { this._defaultTexture?.dispose?.() } catch { /* noop */ }

    if (!abandonRawResources) {
      for (const buf of this.uniformBuffers.values()) { try { this.gl.deleteBuffer(buf) } catch { /* noop */ } }
      for (const fbo of this._rawFbos?.values?.() || []) { try { this.gl.deleteFramebuffer(fbo) } catch { /* noop */ } }
      for (const fbo of this._mrtFbos?.values?.() || []) { try { this.gl.deleteFramebuffer(fbo) } catch { /* noop */ } }
      for (const rb of this._depthRBs?.values?.() || []) { try { this.gl.deleteRenderbuffer(rb) } catch { /* noop */ } }
      try { if (this._emptyVAO) this.gl.deleteVertexArray(this._emptyVAO) } catch { /* noop */ }
      for (const fbo of [this._mipReadFbo, this._mipDrawFbo]) {
        if (fbo) { try { this.gl.deleteFramebuffer(fbo) } catch { /* noop */ } }
      }
    }
    this.uniformBuffers.clear()
    this._rawFbos?.clear?.()
    this._mrtFbos?.clear?.()
    this._depthRBs?.clear?.()
    this._mipReadFbo = null
    this._mipDrawFbo = null
    this._emptyVAO = null
    this._copyWrapper = null
    this._defaultTexture = null
    try { this.effectRenderer?.dispose?.() } catch { /* noop */ }
    this.effectRenderer = null
  }
}

export default BabylonBackend
