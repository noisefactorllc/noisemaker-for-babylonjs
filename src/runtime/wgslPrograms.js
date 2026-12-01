// WGSL program support for the Babylon WebGPU path.
//
// The vendored effect bundles carry a raw WGSL port next to the GLSL source
// (shaders.<prog>.wgsl), written against a raw `var<uniform> uniforms : Uniforms`
// block with packed `uniforms.data[slot].component` accesses. Babylon's WebGPU
// shader processor only accepts its own WGSL dialect (uniform/textures/varyings
// declared Babylon-style, uniforms collected into an automatic uniform buffer,
// outputs written to `fragmentOutputs.color`). This module converts the raw
// WGSL into that dialect, driven by the program's uniformLayout, so the Babylon
// WebGPU engine compiles the port's programs natively — no glslang/twgsl
// transpiler involved (the pinned dependency's bundled transpiler pair is
// broken, and its CDN fallback is a third-party load).

// Babylon-style WGSL fullscreen vertex shader (the WGSL twin of FULLSCREEN_VS:
// position attribute in, uv varying out, clip-space fullscreen quad).
export const FULLSCREEN_VS_WGSL = `attribute position: vec2<f32>;
varying uv: vec2<f32>;
@vertex
fn main(input: VertexInputs) -> FragmentInputs {
  vertexOutputs.position = vec4<f32>(vertexInputs.position, 0.0, 1.0);
  vertexOutputs.uv = vertexInputs.position * 0.5 + 0.5;
}
`

// Babylon-style WGSL fragment twin of the GLSL copy shader: gl_FragCoord texelFetch
// at level 0 with the src/dst ratio (uniforms.uScale). textureLoad keeps the read
// filter-independent exactly as the GLSL texelFetch does, so a mipmapped source is
// never blended through its chain.
export const COPY_FRAGMENT_WGSL = `var src: texture_2d<f32>;
uniform uScale: vec2<f32>;
@fragment
fn main(input: FragmentInputs) -> FragmentOutputs {
  fragmentOutputs.color = textureLoad(src, vec2<i32>(floor(fragmentInputs.position.xy * uniforms.uScale)), 0);
}
`

// The raw WGSL names the builtin position parameter per effect (noise: `position`,
// cellularAutomata/mnca: `fragCoord`), and blit passes a raw struct parameter.
// Both shapes must rewrite to Babylon's dialect, so the entry rewrite derives the
// parameter names from the entry signature itself.

// Map a packed `uniforms.data[slot]` access (with or without a swizzle) back to
// the uniform name through the layout ({name: {slot, components}}).
function uniformNameForAccess (layout, slot, swizzle) {
  if (!layout) return null
  for (const name of Object.keys(layout)) {
    const spec = layout[name]
    if (spec && spec.slot === slot && spec.components === swizzle) return name
  }
  return null
}

// Remove the raw Uniforms block and every @group/@binding decoration: Babylon's
// processor assigns its own bindings, and duplicate attributes are a WGSL error.
function stripRawBindings (source) {
  let out = source.replace(/struct\s+Uniforms\s*\{[^{}]*\}\s*;?/g, '')
  out = out.replace(/(?:@(?:group|binding)\(\s*\w+\s*\)\s*)*var<uniform>\s*\w+\s*:\s*\w+\s*;/g, '')
  out = out.replace(/@(?:group|binding)\(\s*\w+\s*\)\s*/g, '')
  return out
}

// Derive the packed layout from the shader's own unpack statements: every
// `name = uniforms.data[slot]` (optionally i32(...) cast, optionally a swizzle)
// records which slot and components carry that uniform. This makes the transform
// self-sufficient for bundle sources whose layout the pipeline does not supply.
export function extractPackedLayout (source) {
  const layout = {}
  // Same-line matching only: a type annotation must not span lines, or the scan
  // would bridge a signature line to the next statement's `=`.
  const unpack = /([A-Za-z_]\w*)\s*(?::\s*[A-Za-z_<>][^=\n]*?)?\s*=\s*(?:i32\s*\(\s*)?uniforms\s*\.\s*data\s*\[\s*(\d+)\s*\]\s*(?:\.\s*([A-Za-z_]\w*))?/g
  let match
  while ((match = unpack.exec(source)) !== null) {
    const name = match[1]
    const slot = Number(match[2])
    const components = match[3] || 'xyzw'
    layout[name] = { slot, components }
  }
  return layout
}

// Rewrite the fragment entry point to Babylon's shape: `fn main(input: FragmentInputs)
// -> FragmentOutputs`, the raw builtin-position parameter's references become
// `fragmentInputs.position`, a raw struct parameter's references become `input`,
// and `return <expr>;` in the entry body writes `fragmentOutputs.color`. Helper
// functions outside the entry body keep their own returns.
function rewriteFragmentEntry (source) {
  // The entry function name varies across bundles (`main`, `fragmentMain`); the
  // entry is whichever function the @fragment attribute decorates.
  const head = /@fragment\s*fn\s+[A-Za-z_]\w*\s*\(/g
  const match = head.exec(source)
  if (!match) return null
  // Scan the parameter list (it nests: @builtin(position)) to its closing paren.
  let i = match.index + match[0].length
  const paramStart = i
  let parenDepth = 1
  while (i < source.length && parenDepth > 0) {
    const ch = source[i]
    if (ch === '(') parenDepth++
    else if (ch === ')') parenDepth--
    i++
  }
  if (parenDepth !== 0) return null
  const params = source.slice(paramStart, i - 1)
  // Per parameter: an @builtin(position) parameter carries the fragment position
  // (any name); an unannotated struct parameter (e.g. `in: FragmentInput`) carries
  // the varyings. Map each to its Babylon-dialect name.
  let positionName = null
  let structParamName = null
  for (const part of params.split(',')) {
    const builtin = /@builtin\s*\(\s*position\s*\)\s*([A-Za-z_]\w*)\s*:/.exec(part)
    if (builtin) { positionName = builtin[1]; continue }
    const plain = /^\s*([A-Za-z_]\w*)\s*:\s*([A-Za-z_]\w*)\s*$/.exec(part)
    if (plain && /^[A-Z]/.test(plain[2])) structParamName = plain[1]
  }
  // From the closing paren, skip the return type to the entry body's opening brace,
  // then brace-match that body so helper functions keep their own returns.
  while (i < source.length && source[i] !== '{') i++
  if (i >= source.length) return null
  const bodyStart = i + 1
  let depth = 1
  i = bodyStart
  while (i < source.length && depth > 0) {
    const ch = source[i]
    if (ch === '{') depth++
    else if (ch === '}') depth--
    i++
  }
  if (depth !== 0) return null
  const body = source.slice(bodyStart, i - 1)
  let converted = body
  if (positionName) {
    converted = converted.replace(new RegExp(`(?<![\\w.])${positionName}(?![\\w])`, 'g'), 'fragmentInputs.position')
  }
  if (structParamName) {
    converted = converted.replace(new RegExp(`(?<![\\w.])${structParamName}(?![\\w])`, 'g'), 'input')
  }
  converted = converted.replace(/return\s+([^;]+);/g, 'fragmentOutputs.color = $1; return fragmentOutputs;')
  return source.slice(0, match.index) +
    '@fragment\nfn main(input: FragmentInputs) -> FragmentOutputs {' +
    converted + source.slice(i - 1)
}

// Replace every `uniforms.data[slot]` access (bare whole-slot, or with a swizzle)
// with `uniforms.<name>` through the merged layout, and derive each uniform's WGSL
// type from how the shader consumes it: an i32(...) cast keeps its cast (i32), a
// bare slot or 4-component swizzle is vec4<f32>, 3 components vec3<f32>, 2
// components vec2<f32>, one component f32. The setter kinds feed _bindUniforms:
// GLSL 'int'/'bool' no longer apply, because the WGSL port reads some of those
// uniforms as floats.
function repackUniforms (source, layout) {
  const types = new Map()
  let unresolved = false
  const typeFor = (name, swizzle) => {
    if (!types.has(name)) {
      if (swizzle === null || swizzle.length >= 4) types.set(name, 'vec4<f32>')
      else if (swizzle.length === 3) types.set(name, 'vec3<f32>')
      else if (swizzle.length === 2) types.set(name, 'vec2<f32>')
      else types.set(name, 'f32')
    }
  }
  // First pass on the ORIGINAL source: an i32(...) cast wrapper around a packed
  // access marks an integer uniform (the WGSL port reads it as i32).
  const castToken = /i32\s*\(\s*uniforms\s*\.\s*data\s*\[\s*(\d+)\s*\]\s*(?:\.\s*([A-Za-z_]\w*))?\s*\)/g
  let castMatch
  while ((castMatch = castToken.exec(source)) !== null) {
    const name = uniformNameForAccess(layout, Number(castMatch[1]), castMatch[2] || 'xyzw')
    if (name && !types.has(name)) types.set(name, 'i32')
  }
  // Second pass performs the replacement. A bare `uniforms.data[slot]` (no dot
  // follows) maps to the slot's whole vec4; a swizzle maps through the layout.
  const replaced = source.replace(
    /uniforms\s*\.\s*data\s*\[\s*(\d+)\s*\]\s*(?:(\.\s*[A-Za-z_]\w*))?/g,
    (raw, slotStr, dotSwizzle) => {
      const swizzle = dotSwizzle ? dotSwizzle.slice(1) : 'xyzw'
      const name = uniformNameForAccess(layout, Number(slotStr), swizzle)
      // Unresolvable tokens (dynamic indices, comment mentions) stay as-is; the
      // unresolved probe above decides whether the program is supported at all.
      if (!name) return raw
      typeFor(name, dotSwizzle ? swizzle : null)
      return `uniforms.${name}`
    }
  )
  // The unresolved check runs on non-comment code: comments mentioning the packed
  // form are documentation, not accesses. A code access the merged layout cannot
  // name (dynamic indices, uncovered slots) makes the whole program unsupported.
  const codeWithoutComments = source.replace(/^\s*\/\/.*$/gm, '')
  const accessToken = /uniforms\s*\.\s*data\s*\[\s*(\d+)\s*\]\s*(?:\.\s*([A-Za-z_]\w*))?/g
  let probe
  while ((probe = accessToken.exec(codeWithoutComments)) !== null) {
    if (!uniformNameForAccess(layout, Number(probe[1]), probe[2] || 'xyzw')) { unresolved = true; break }
  }
  // A non-numeric slot index (a runtime expression) has no uniform name at all.
  if (!unresolved && /uniforms\s*\.\s*data\s*\[\s*[^\s\d]/.test(codeWithoutComments)) unresolved = true
  const declarations = []
  const setterTypes = {}
  const uniformNames = []
  for (const [name, type] of types) {
    declarations.push(`uniform ${name}: ${type};`)
    uniformNames.push(name)
    setterTypes[name] = type === 'i32' ? 'int'
      : type === 'vec2<f32>' ? 'vec2'
        : type === 'vec3<f32>' ? 'vec3'
          : type === 'vec4<f32>' ? 'vec4' : 'float'
  }
  return { replaced, declarations, setterTypes, uniformNames, unresolved }
}

// Convert a raw effect WGSL fragment into Babylon's WGSL dialect.
// Returns null when the source does not match the raw shape this port emits
// (the caller turns that into a structured compile diagnostic).
export function buildBabylonWGSLFragment (wgsl, uniformLayout) {
  if (typeof wgsl !== 'string' || wgsl.length === 0) return null
  let out = stripRawBindings(wgsl)
  out = rewriteFragmentEntry(out)
  if (out === null) return null
  // The pipeline-supplied layout names the uniform the pipeline binds, so it wins
  // for name resolution. The shader's own unpack statements fill the slots the
  // layout does not cover (and name those uniforms after the shader's own privates).
  const merged = { ...(uniformLayout || {}) }
  const claimed = new Set(Object.values(merged).map(spec => `${spec.slot}:${spec.components}`))
  for (const [name, spec] of Object.entries(extractPackedLayout(out))) {
    const key = `${spec.slot}:${spec.components}`
    if (!claimed.has(key)) {
      claimed.add(key)
      merged[name] = spec
    }
  }
  const { replaced, declarations, setterTypes, uniformNames, unresolved } = repackUniforms(out, merged)
  out = replaced
  // Packed accesses the merged layout cannot name (dynamic indices such as
  // `uniforms.data[base + pair]`, or slots no unpack statement or layout entry
  // covers) have no Babylon uniform-buffer equivalent: the program is rejected
  // with a structured diagnostic instead of silently rendering wrong pixels.
  if (unresolved) return { unsupported: 'dynamic-packed-uniform-access' }
  // The vertex shader always outputs the uv varying; declaring it here lets a
  // fragment read `input.uv` (blit does) and is harmless when unused (noise).
  const preamble = declarations.length ? declarations.join('\n') + '\n' : ''
  out = 'varying uv: vec2<f32>;\n' + preamble + out
  const samplerNames = []
  const textureToken = /var\s+(\w+)\s*:\s*texture_\w+/g
  let samplerMatch
  while ((samplerMatch = textureToken.exec(out)) !== null) samplerNames.push(samplerMatch[1])
  return { fragment: out, uniformTypes: setterTypes, uniformNames, samplerNames }
}
