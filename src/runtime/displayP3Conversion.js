/**
 * The sRGB to Display P3 frame export conversion.
 *
 * Under 'display-p3', the export shaders run these steps on each pixel:
 * 1. clamp the premultiplied value to 0 to 1, as an 8-bit sRGB surface holds it;
 * 2. unpremultiply;
 * 3. decode the sRGB transfer function, extended to negative and over-range values;
 * 4. convert the sRGB primaries to the Display P3 primaries;
 * 5. encode with the sRGB curve, which Display P3 uses too, extended;
 * 6. premultiply (or recover straight color);
 * 7. clamp the result to 0 to 1.
 *
 * A pixel at alpha 0 cannot be unpremultiplied; its clamped color is converted
 * as it is and keeps alpha 0, as a canvas keeps it.
 *
 * The constants are held once, here. The GLSL functions are made from them,
 * and exportDisplayP3() is the same conversion in JavaScript, which the tests
 * use.
 */

/** Linear sRGB to linear Display P3, row by row. Both spaces share the D65 white point. */
export const SRGB_TO_DISPLAY_P3 = Object.freeze([
  Object.freeze([0.8224621, 0.1775380, 0.0]),
  Object.freeze([0.0331941, 0.9668058, 0.0]),
  Object.freeze([0.0170827, 0.0723974, 0.9105199])
])

/** The sRGB transfer function's constants. */
const DECODE_EDGE = 0.04045
const ENCODE_EDGE = 0.0031308
const LINEAR_SLOPE = 12.92
const OFFSET = 0.055
const SCALE = 1.055
const GAMMA = 2.4

/**
 * Decode the sRGB transfer function, extended to negative and over-range
 * values by its odd mirror: decode(-v) is -decode(v).
 * @param {number} value
 * @returns {number}
 */
export function decodeSrgb (value) {
  const magnitude = Math.abs(value)
  const linear = magnitude <= DECODE_EDGE
    ? magnitude / LINEAR_SLOPE
    : ((magnitude + OFFSET) / SCALE) ** GAMMA
  return Math.sign(value) * linear
}

/**
 * Encode with the sRGB transfer function, extended in the same way.
 * @param {number} value
 * @returns {number}
 */
export function encodeSrgb (value) {
  const magnitude = Math.abs(value)
  const encoded = magnitude <= ENCODE_EDGE
    ? magnitude * LINEAR_SLOPE
    : SCALE * magnitude ** (1 / GAMMA) - OFFSET
  return Math.sign(value) * encoded
}

const apply3 = (m, v) => m.map(row => row[0] * v[0] + row[1] * v[1] + row[2] * v[2])
const clamp01 = v => Math.min(1, Math.max(0, v))
// Magnitude threshold below which ((m + OFFSET) / SCALE) ** GAMMA stays well
// within float64 range (overflow occurs near 2.7e128); above it we factor out
// max(|r|, |g|, |b|) so homogeneous power terms stay in [-1, 1] with zero NaN.
const OVERFLOW_SCALE_THRESHOLD = 1e100

function assertColorVec (vec, minLen, fnName) {
  const isNumericList = Array.isArray(vec) || (
    ArrayBuffer.isView(vec) &&
    !(vec instanceof DataView) &&
    !(vec instanceof BigInt64Array) &&
    !(vec instanceof BigUint64Array)
  )
  if (!isNumericList || !(vec.length >= minLen)) {
    throw new TypeError(`${fnName} requires a ${minLen}-element color array`)
  }
  const isArr = Array.isArray(vec)
  for (let i = 0; i < minLen; i++) {
    if ((isArr && !Object.hasOwn(vec, i)) || typeof vec[i] !== 'number') {
      throw new TypeError(`${fnName} requires numeric color channels`)
    }
  }
}

function convertScaledRgb (matrix, rgb) {
  const maxMag = Math.max(Math.abs(rgb[0]), Math.abs(rgb[1]), Math.abs(rgb[2]))
  if (!Number.isFinite(maxMag) || maxMag < OVERFLOW_SCALE_THRESHOLD) {
    return apply3(matrix, rgb.map(decodeSrgb)).map(encodeSrgb)
  }
  const scaledLinear = rgb.map(c => {
    const m = Math.abs(c)
    if (m <= DECODE_EDGE) return 0
    return Math.sign(c) * (((m + OFFSET) / maxMag) ** GAMMA)
  })
  return apply3(matrix, scaledLinear).map(w => {
    if (w === 0) return 0
    return Math.sign(w) * (maxMag * (Math.abs(w) ** (1 / GAMMA)) - OFFSET)
  })
}

function convertPremultipliedToDisplayP3 (rawRgb, alpha, premultiply) {
  const straight = [rawRgb[0] / alpha, rawRgb[1] / alpha, rawRgb[2] / alpha]
  const maxStraight = Math.max(Math.abs(straight[0]), Math.abs(straight[1]), Math.abs(straight[2]))
  if (Number.isFinite(maxStraight) && maxStraight < OVERFLOW_SCALE_THRESHOLD) {
    const p3 = apply3(SRGB_TO_DISPLAY_P3, straight.map(decodeSrgb)).map(encodeSrgb)
    return premultiply ? p3.map(c => clamp01(c * alpha)) : p3.map(clamp01)
  }
  // Unpremultiplied magnitude is huge or overflowed on tiny positive alpha.
  // Factor out max(|rawRgb|) / alpha so alpha cancels identically without
  // overflowing decodeSrgb or dividing finite RGB by subnormal alpha.
  const maxPremul = Math.max(Math.abs(rawRgb[0]), Math.abs(rawRgb[1]), Math.abs(rawRgb[2]))
  if (maxPremul === 0) return [0, 0, 0]
  if (!Number.isFinite(maxPremul)) {
    const p3 = apply3(SRGB_TO_DISPLAY_P3, straight.map(decodeSrgb)).map(encodeSrgb)
    return premultiply ? p3.map(c => clamp01(c * alpha)) : p3.map(clamp01)
  }
  const scaledLinear = rawRgb.map(c => (c === 0 ? 0 : Math.sign(c) * ((Math.abs(c) / maxPremul) ** GAMMA)))
  const w = apply3(SRGB_TO_DISPLAY_P3, scaledLinear)
  if (premultiply) {
    return w.map(v => {
      if (v === 0) return 0
      return clamp01(Math.sign(v) * maxPremul * (Math.abs(v) ** (1 / GAMMA)))
    })
  }
  return w.map(v => (v > 0 ? 1 : 0))
}

/**
 * The frame export conversion of one premultiplied surface pixel, in
 * JavaScript: reads the stored surface pixel as premultiplied extended sRGB
 * (as canvas presentation does), clamps stored RGB to sRGB unless the caller
 * passes clampToSrgb false, recovers straight color when alpha > 0, converts to
 * Display P3, and applies the requested alpha mode. Premultiplied and opaque
 * multiply by alpha before the final [0, 1] clamp so they match canvas
 * presentation (and canvas composited over black for opaque).
 * @param {number[]} rgba - Premultiplied extended sRGB, as a surface holds it
 * @param {object} [options]
 * @param {boolean} [options.clampToSrgb=true] - false for a program that declares `gamut p3`
 * @param {'straight'|'opaque'|'premultiplied'} [options.alphaMode='straight']
 * @returns {number[]} Display P3 RGBA in the requested alpha mode, 0 to 1
 */
export function exportDisplayP3 (rgba, options = {}) {
  assertColorVec(rgba, 4, 'exportDisplayP3')
  const [r, g, b, a] = rgba
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {}
  const rawClamp = Object.hasOwn(opts, 'clampToSrgb') ? opts.clampToSrgb : undefined
  const clampToSrgb = rawClamp === undefined ? true : rawClamp
  const rawAlphaMode = Object.hasOwn(opts, 'alphaMode') ? opts.alphaMode : undefined
  const alphaMode = rawAlphaMode === undefined ? 'straight' : rawAlphaMode
  if (alphaMode !== 'straight' && alphaMode !== 'opaque' && alphaMode !== 'premultiplied') {
    throw new TypeError("Display P3 frame export alphaMode must be 'opaque', 'straight', or 'premultiplied'")
  }
  const alpha = clamp01(a)
  const first = clampToSrgb ? clamp01 : c => c
  const rawRgb = [first(r), first(g), first(b)]
  if (alpha <= 0) {
    const shown = convertScaledRgb(SRGB_TO_DISPLAY_P3, rawRgb).map(clamp01)
    return [...shown, alphaMode === 'opaque' ? 1 : 0]
  }
  if (alphaMode === 'straight') {
    return [...convertPremultipliedToDisplayP3(rawRgb, alpha, false), alpha]
  }
  const premultiplied = convertPremultipliedToDisplayP3(rawRgb, alpha, true)
  return [...premultiplied, alphaMode === 'opaque' ? 1 : alpha]
}

const glslFloat = n => (Number.isInteger(n) ? n.toFixed(1) : String(n))

// GLSL matrices take columns.
const columns = SRGB_TO_DISPLAY_P3[0].map((_, column) => SRGB_TO_DISPLAY_P3.map(row => row[column]))

// The matrix and the extended curves, in GLSL ES 3.00.
export const CURVES_GLSL = `
const mat3 NM_SRGB_TO_DISPLAY_P3 = mat3(
    ${columns.map(column => column.map(glslFloat).join(', ')).join(',\n    ')});
vec3 nmDecodeSrgb(vec3 v) {
    vec3 m = abs(v);
    vec3 lo = m / ${glslFloat(LINEAR_SLOPE)};
    vec3 hi = pow((m + ${glslFloat(OFFSET)}) / ${glslFloat(SCALE)}, vec3(${glslFloat(GAMMA)}));
    return sign(v) * mix(hi, lo, lessThanEqual(m, vec3(${glslFloat(DECODE_EDGE)})));
}
vec3 nmEncodeSrgb(vec3 v) {
    vec3 m = abs(v);
    vec3 lo = m * ${glslFloat(LINEAR_SLOPE)};
    vec3 hi = ${glslFloat(SCALE)} * pow(m, vec3(1.0 / ${glslFloat(GAMMA)})) - ${glslFloat(OFFSET)};
    return sign(v) * mix(hi, lo, lessThanEqual(m, vec3(${glslFloat(ENCODE_EDGE)})));
}
`

/**
 * The frame export conversion in GLSL ES 3.00:
 * - nmExportDisplayP3Straight(vec4, bool) -> vec4: recovers straight Display P3
 *   from a premultiplied surface pixel and clamps RGB to 0 to 1.
 * - nmExportDisplayP3Premultiplied(vec4, bool) -> vec4: matches canvas
 *   presentation, multiplying by alpha before clamping to 0 to 1.
 * The bool is false for a program that declares `gamut p3`, which skips the
 * sRGB clamp.
 */
export const EXPORT_DISPLAY_P3_GLSL = `${CURVES_GLSL}vec4 nmExportDisplayP3Straight(vec4 c, bool clampToSrgb) {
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
