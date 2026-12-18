const ALPHA_MODE = Object.freeze({
  straight: 0,
  opaque: 1,
  premultiplied: 2
})

const RESOLVE_VERTEX_SHADER = `#version 300 es
precision highp float;

void main() {
    vec2 position = vec2(
        float((gl_VertexID << 1) & 2),
        float(gl_VertexID & 2)
    );
    gl_Position = vec4(position * 2.0 - 1.0, 0.0, 1.0);
}
`

const RESOLVE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D u_texture;
uniform int u_alphaMode;
out vec4 fragColor;

void main() {
    ivec2 sourceSize = textureSize(u_texture, 0);
    ivec2 sourceCoord = ivec2(
        int(gl_FragCoord.x),
        sourceSize.y - 1 - int(gl_FragCoord.y)
    );
    vec4 color = texelFetch(u_texture, sourceCoord, 0);
    if (u_alphaMode == 1) {
        color.a = 1.0;
    } else if (u_alphaMode == 2) {
        color.rgb *= color.a;
    }
    // Match synchronous float readback before normalized storage.
    fragColor = floor(clamp(color, 0.0, 1.0) * 255.0 + 0.5) / 255.0;
}
`

// The Display P3 present conversion from the 2.x reference engine: clamp the
// premultiplied surface value to sRGB (unless the program declares `gamut p3`),
// unpremultiply, decode the sRGB curve, rotate sRGB primaries to Display P3,
// encode with the same curve, then reapply alpha for premultiplied and opaque.
const EXPORT_DISPLAY_P3_GLSL = `
const mat3 NM_SRGB_TO_DISPLAY_P3 = mat3(
    0.8224621, 0.0331941, 0.0170827,
    0.177538, 0.9668058, 0.0723974,
    0.0, 0.0, 0.9105199);
vec3 nmDecodeSrgb(vec3 v) {
    vec3 m = abs(v);
    vec3 lo = m / 12.92;
    vec3 hi = pow((m + 0.055) / 1.055, vec3(2.4));
    return sign(v) * mix(hi, lo, lessThanEqual(m, vec3(0.04045)));
}
vec3 nmEncodeSrgb(vec3 v) {
    vec3 m = abs(v);
    vec3 lo = m * 12.92;
    vec3 hi = 1.055 * pow(m, vec3(0.4166666666666667)) - 0.055;
    return sign(v) * mix(hi, lo, lessThanEqual(m, vec3(0.0031308)));
}
vec4 nmExportDisplayP3Straight(vec4 c, bool clampToSrgb) {
    float a = clamp(c.a, 0.0, 1.0);
    vec3 premultiplied = clampToSrgb ? clamp(c.rgb, 0.0, 1.0) : c.rgb;
    if (a <= 0.0) {
        return vec4(clamp(nmEncodeSrgb(NM_SRGB_TO_DISPLAY_P3 * nmDecodeSrgb(premultiplied)), 0.0, 1.0), 0.0);
    }
    vec3 rgb = nmEncodeSrgb(NM_SRGB_TO_DISPLAY_P3 * nmDecodeSrgb(premultiplied / a));
    return vec4(clamp(rgb, 0.0, 1.0), a);
}
vec4 nmExportDisplayP3Premultiplied(vec4 c, bool clampToSrgb) {
    float a = clamp(c.a, 0.0, 1.0);
    vec3 premultiplied = clampToSrgb ? clamp(c.rgb, 0.0, 1.0) : c.rgb;
    if (a <= 0.0) {
        return vec4(clamp(nmEncodeSrgb(NM_SRGB_TO_DISPLAY_P3 * nmDecodeSrgb(premultiplied)), 0.0, 1.0), 0.0);
    }
    vec3 rgb = nmEncodeSrgb(NM_SRGB_TO_DISPLAY_P3 * nmDecodeSrgb(premultiplied / a));
    return vec4(clamp(rgb * a, 0.0, 1.0), a);
}
`

const DISPLAY_P3_RESOLVE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D u_texture;
uniform int u_alphaMode;
uniform bool u_clampToSrgb;
out vec4 fragColor;
${EXPORT_DISPLAY_P3_GLSL}
void main() {
    ivec2 sourceSize = textureSize(u_texture, 0);
    ivec2 sourceCoord = ivec2(
        int(gl_FragCoord.x),
        sourceSize.y - 1 - int(gl_FragCoord.y)
    );
    vec4 color = texelFetch(u_texture, sourceCoord, 0);
    vec4 resolved;
    if (u_alphaMode == 0) {
        resolved = nmExportDisplayP3Straight(color, u_clampToSrgb);
    } else {
        vec4 premultiplied = nmExportDisplayP3Premultiplied(color, u_clampToSrgb);
        resolved = u_alphaMode == 1 ? vec4(premultiplied.rgb, 1.0) : premultiplied;
    }
    // Match synchronous float readback before normalized storage.
    fragColor = floor(clamp(resolved, 0.0, 1.0) * 255.0 + 0.5) / 255.0;
}
`

function validateDescriptor (descriptor) {
  if (!descriptor || typeof descriptor !== 'object') {
    throw new TypeError('Frame export descriptor must be an object')
  }
  if (!Number.isSafeInteger(descriptor.width) || descriptor.width <= 0) {
    throw new RangeError('Frame export width must be a positive integer')
  }
  if (!Number.isSafeInteger(descriptor.height) || descriptor.height <= 0) {
    throw new RangeError('Frame export height must be a positive integer')
  }
  if (descriptor.format !== 'rgba8unorm') {
    throw new TypeError("Babylon frame export format must be 'rgba8unorm'")
  }
  if (descriptor.colorSpace !== 'srgb' && descriptor.colorSpace !== 'display-p3') {
    throw new TypeError("Babylon frame export colorSpace must be 'srgb' or 'display-p3'")
  }
  if (!Object.hasOwn(ALPHA_MODE, descriptor.alphaMode)) {
    throw new TypeError("Babylon frame export alphaMode must be 'opaque', 'straight', or 'premultiplied'")
  }
  if (!Number.isFinite(descriptor.fps) || descriptor.fps <= 0) {
    throw new RangeError('Frame export fps must be finite and positive')
  }

  const byteLength = descriptor.width * descriptor.height * 4
  if (!Number.isSafeInteger(byteLength)) {
    throw new RangeError('Frame export dimensions are too large')
  }
  return byteLength
}

function deleteIfPresent (gl, method, value) {
  if (value) gl[method](value)
}

const NO_ERROR = Symbol('no-error')

function firstError (current, error) {
  return current !== NO_ERROR ? current : error
}

export class BabylonFrameExportAdapter {
  constructor (backend) {
    if (!backend?.gl || !(backend.textures instanceof Map)) {
      throw new TypeError('Babylon frame export requires a backend with gl and textures')
    }
    this.backend = backend
    this.gl = backend.gl
    this._program = null
    this._displayP3Program = null
    this._slotCount = 0
  }

  createSlot (index, descriptor) {
    const byteLength = validateDescriptor(descriptor)
    const gl = this.gl
    const slot = {
      index,
      width: descriptor.width,
      height: descriptor.height,
      colorSpace: descriptor.colorSpace,
      alphaMode: ALPHA_MODE[descriptor.alphaMode],
      texture: null,
      framebuffer: null,
      pbo: null,
      fence: null,
      ready: false,
      destroyed: false,
      registered: false,
      data: new Uint8Array(byteLength),
      frame: null
    }
    slot.frame = {
      width: descriptor.width,
      height: descriptor.height,
      rowStride: descriptor.width * 4,
      data: slot.data
    }

    try {
      if (slot.colorSpace === 'display-p3') this._ensureDisplayP3Program()
      else this._ensureProgram()

      slot.texture = gl.createTexture()
      if (!slot.texture) throw new Error('Failed to create Babylon frame export resolve texture')
      gl.bindTexture(gl.TEXTURE_2D, slot.texture)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, slot.width, slot.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

      slot.framebuffer = gl.createFramebuffer()
      if (!slot.framebuffer) throw new Error('Failed to create Babylon frame export framebuffer')
      gl.bindFramebuffer(gl.FRAMEBUFFER, slot.framebuffer)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, slot.texture, 0)
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error('Babylon frame export framebuffer is incomplete')
      }

      slot.pbo = gl.createBuffer()
      if (!slot.pbo) throw new Error('Failed to create Babylon frame export pixel pack buffer')
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo)
      gl.bufferData(gl.PIXEL_PACK_BUFFER, byteLength, gl.STREAM_READ)

      this._resetState()
      slot.registered = true
      this._slotCount++
      return slot
    } catch (error) {
      this._destroyResources(slot)
      if (this._slotCount === 0) this._destroyProgram()
      try {
        this._resetState()
      } catch {
        // Preserve the original slot creation error.
      }
      throw error
    }
  }

  begin (slot, textureId) {
    this._assertUsableSlot(slot)
    if (slot.fence) throw new Error('Babylon frame export slot is already pending')

    const source = this.backend.textures.get(textureId)
    const sourceHandle = this.backend._glTexOf(source)
    if (!sourceHandle) {
      throw new Error(`Babylon frame export texture ${String(textureId)} not found`)
    }
    if (source.width !== slot.width || source.height !== slot.height) {
      throw new Error(
        `Babylon frame export source extent ${String(source.width)}x${String(source.height)} ` +
        `does not match configured extent ${slot.width}x${slot.height}`
      )
    }
    if (!this.backend._emptyVAO) {
      throw new Error('Babylon frame export fullscreen geometry is unavailable')
    }

    const gl = this.gl
    const displayP3 = slot.colorSpace === 'display-p3'
    const program = displayP3 ? this._displayP3Program : this._program
    slot.ready = false
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, slot.framebuffer)
      gl.viewport(0, 0, slot.width, slot.height)
      gl.disable(gl.BLEND)
      gl.disable(gl.DEPTH_TEST)
      gl.disable(gl.SCISSOR_TEST)
      gl.disable(gl.CULL_FACE)
      gl.useProgram(program.handle)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, sourceHandle)
      gl.uniform1i(program.textureLocation, 0)
      gl.uniform1i(program.alphaModeLocation, slot.alphaMode)
      if (displayP3) gl.uniform1i(program.clampToSrgbLocation, this.backend.gamutOf?.() === 'p3' ? 0 : 1)
      gl.bindVertexArray(this.backend._emptyVAO)
      gl.drawArrays(gl.TRIANGLES, 0, 3)

      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo)
      gl.readPixels(0, 0, slot.width, slot.height, gl.RGBA, gl.UNSIGNED_BYTE, 0)
      slot.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
      if (!slot.fence) throw new Error('Failed to create Babylon frame export fence')
      gl.flush()
      this._resetState()
    } catch (error) {
      try {
        this._deleteFence(slot)
      } catch {
        // Preserve the original GPU operation failure.
      }
      try {
        this._resetState()
      } catch {
        // Preserve the original GPU operation failure.
      }
      throw error
    }
  }

  poll (slot) {
    this._assertUsableSlot(slot)
    if (!slot.fence) throw new Error('Babylon frame export slot has no pending fence')
    if (slot.ready) return true

    const gl = this.gl
    let status
    try {
      status = gl.clientWaitSync(slot.fence, 0, 0)
    } catch (error) {
      try {
        this._deleteFence(slot)
      } catch {
        // Preserve the original fence wait failure.
      }
      throw error
    }
    if (status === gl.TIMEOUT_EXPIRED) return false
    if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) {
      slot.ready = true
      return true
    }

    try {
      this._deleteFence(slot)
    } catch {
      // Preserve the wait status failure below; the fence state is already cleared.
    }
    if (status === gl.WAIT_FAILED) {
      throw new Error('Babylon frame export fence wait failed')
    }
    throw new Error(`Unexpected Babylon frame export fence status: ${String(status)}`)
  }

  read (slot) {
    this._assertUsableSlot(slot)
    if (!slot.fence || !slot.ready) {
      throw new Error('Babylon frame export slot is not ready after a signaled poll')
    }

    const gl = this.gl
    let frame = null
    let readFailed = false
    let cleanupError = NO_ERROR
    try {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo)
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, slot.data)
      frame = slot.frame
    } catch (error) {
      readFailed = true
      throw error
    } finally {
      try {
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
      } catch (error) {
        cleanupError = firstError(cleanupError, error)
      }
      try {
        this._deleteFence(slot)
      } catch (error) {
        cleanupError = firstError(cleanupError, error)
      }
      try {
        this.backend.engine?.wipeCaches?.(true)
      } catch (error) {
        cleanupError = firstError(cleanupError, error)
      }
    }
    if (!readFailed && cleanupError !== NO_ERROR) throw cleanupError
    return frame
  }

  destroySlot (slot) {
    if (!slot || slot.destroyed) return
    slot.destroyed = true
    let error = this._destroyResources(slot)
    if (slot.registered) {
      slot.registered = false
      this._slotCount--
    }
    if (this._slotCount === 0) {
      error = firstError(error, this._destroyProgram())
    }
    try {
      this.backend.engine?.wipeCaches?.(true)
    } catch (wipeError) {
      error = firstError(error, wipeError)
    }
    if (error !== NO_ERROR) throw error
  }

  _assertUsableSlot (slot) {
    if (!slot || slot.destroyed || !slot.registered) {
      throw new Error('Babylon frame export slot is not usable')
    }
  }

  _compileShader (type, source) {
    const gl = this.gl
    const shader = gl.createShader(type)
    if (!shader) throw new Error('Failed to create Babylon frame export shader')
    try {
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const message = gl.getShaderInfoLog(shader) || 'unknown compile error'
        throw new Error(`Failed to compile Babylon frame export shader: ${message}`)
      }
      return shader
    } catch (error) {
      try {
        gl.deleteShader(shader)
      } catch {
        // Preserve the original shader compilation failure.
      }
      throw error
    }
  }

  _ensureProgram () {
    if (this._program) return
    this._program = this._linkProgram(RESOLVE_FRAGMENT_SHADER)
  }

  _ensureDisplayP3Program () {
    if (this._displayP3Program) return
    this._displayP3Program = this._linkProgram(DISPLAY_P3_RESOLVE_FRAGMENT_SHADER)
  }

  _linkProgram (fragmentSource) {
    const gl = this.gl
    let vertexShader = null
    let fragmentShader = null
    let handle = null
    let program = null
    let failed = false
    let cleanupError = NO_ERROR
    try {
      vertexShader = this._compileShader(gl.VERTEX_SHADER, RESOLVE_VERTEX_SHADER)
      fragmentShader = this._compileShader(gl.FRAGMENT_SHADER, fragmentSource)
      handle = gl.createProgram()
      if (!handle) throw new Error('Failed to create Babylon frame export program')
      gl.attachShader(handle, vertexShader)
      gl.attachShader(handle, fragmentShader)
      gl.linkProgram(handle)
      if (!gl.getProgramParameter(handle, gl.LINK_STATUS)) {
        const message = gl.getProgramInfoLog(handle) || 'unknown link error'
        throw new Error(`Failed to link Babylon frame export program: ${message}`)
      }
      program = {
        handle,
        textureLocation: gl.getUniformLocation(handle, 'u_texture'),
        alphaModeLocation: gl.getUniformLocation(handle, 'u_alphaMode')
      }
      if (fragmentSource !== RESOLVE_FRAGMENT_SHADER) {
        program.clampToSrgbLocation = gl.getUniformLocation(handle, 'u_clampToSrgb')
      }
    } catch (error) {
      failed = true
      try {
        deleteIfPresent(gl, 'deleteProgram', handle)
      } catch {
        // Preserve the original link failure.
      }
      throw error
    } finally {
      try {
        deleteIfPresent(gl, 'deleteShader', vertexShader)
      } catch (error) {
        cleanupError = firstError(cleanupError, error)
      }
      try {
        deleteIfPresent(gl, 'deleteShader', fragmentShader)
      } catch (error) {
        cleanupError = firstError(cleanupError, error)
      }
    }
    if (!failed && cleanupError !== NO_ERROR) {
      try {
        deleteIfPresent(gl, 'deleteProgram', handle)
      } catch {
        // Preserve the shader cleanup failure.
      }
      throw cleanupError
    }
    return program
  }

  _resetState () {
    const gl = this.gl
    let error = NO_ERROR
    for (const step of [
      () => gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null),
      () => gl.bindVertexArray(null),
      () => gl.bindTexture(gl.TEXTURE_2D, null),
      () => gl.useProgram(null),
      () => gl.bindFramebuffer(gl.FRAMEBUFFER, null),
      () => this.backend.engine?.wipeCaches?.(true)
    ]) {
      try {
        step()
      } catch (stepError) {
        error = firstError(error, stepError)
      }
    }
    if (error !== NO_ERROR) throw error
  }

  _deleteFence (slot) {
    const fence = slot.fence
    slot.fence = null
    slot.ready = false
    if (fence) {
      this.gl.deleteSync(fence)
    }
  }

  _destroyResources (slot) {
    const pbo = slot.pbo
    const framebuffer = slot.framebuffer
    const texture = slot.texture
    slot.pbo = null
    slot.framebuffer = null
    slot.texture = null
    let error = NO_ERROR
    try {
      this._deleteFence(slot)
    } catch (fenceError) {
      error = firstError(error, fenceError)
    }
    try {
      deleteIfPresent(this.gl, 'deleteBuffer', pbo)
    } catch (bufferError) {
      error = firstError(error, bufferError)
    }
    try {
      deleteIfPresent(this.gl, 'deleteFramebuffer', framebuffer)
    } catch (framebufferError) {
      error = firstError(error, framebufferError)
    }
    try {
      deleteIfPresent(this.gl, 'deleteTexture', texture)
    } catch (textureError) {
      error = firstError(error, textureError)
    }
    return error
  }

  _destroyProgram () {
    const program = this._program
    const displayP3Program = this._displayP3Program
    this._program = null
    this._displayP3Program = null
    let error = NO_ERROR
    for (const entry of [program, displayP3Program]) {
      if (!entry) continue
      try {
        this.gl.deleteProgram(entry.handle)
      } catch (programError) {
        error = firstError(error, programError)
      }
    }
    return error
  }
}
