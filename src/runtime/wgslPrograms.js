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

// ---- comment-blanked scans --------------------------------------------------
// Blank every WGSL line and (nested) block comment while keeping each character's
// offset, so a comment can never close a struct body, hide a brace, or supply an
// entry point to the scanners below (upstream webgpu.js stripWGSLComments). Newlines
// survive so line-oriented scans still see the source's line structure, and the
// original source stays the text that reaches the shader.
function stripWgslComments (source) {
  let out = ''
  let blockDepth = 0
  for (let i = 0; i < source.length;) {
    const ch = source[i]
    const next = source[i + 1]
    if (blockDepth > 0) {
      if (ch === '/' && next === '*') { out += '  '; blockDepth++; i += 2 }
      else if (ch === '*' && next === '/') { out += '  '; blockDepth--; i += 2 }
      else { out += ch === '\n' ? '\n' : ' '; i++ }
    } else if (ch === '/' && next === '/') {
      out += '  '
      i += 2
      while (i < source.length && source[i] !== '\n') { out += ' '; i++ }
    } else if (ch === '/' && next === '*') {
      out += '  '
      blockDepth = 1
      i += 2
    } else {
      out += ch
      i++
    }
  }
  return out
}

// Index of the character after the `)` that closes the `(` at openIndex, or -1.
function skipBalancedParens (source, openIndex) {
  if (source[openIndex] !== '(') return -1
  let depth = 1
  for (let i = openIndex + 1; i < source.length; i++) {
    if (source[i] === '(') depth++
    else if (source[i] === ')' && --depth === 0) return i + 1
  }
  return -1
}

// Every `struct <Name> { ... }` declaration, located by brace matching on the
// comment-blanked source. The offsets index the original source as well, so a
// caller can splice the declaration out of (or stash it from) the raw text.
function structRanges (source) {
  const clean = stripWgslComments(source)
  const ranges = []
  const head = /\bstruct\s+([A-Za-z_]\w*)\s*\{/g
  let match
  while ((match = head.exec(clean)) !== null) {
    const bodyStart = match.index + match[0].length
    let depth = 1
    let i = bodyStart
    while (i < clean.length && depth > 0) {
      if (clean[i] === '{') depth++
      else if (clean[i] === '}') depth--
      i++
    }
    if (depth !== 0) break
    ranges.push({ name: match[1], start: match.index, end: i, bodyStart, bodyEnd: i - 1 })
    head.lastIndex = i
  }
  return ranges
}

// Remove every raw uniform-buffer and sampler declaration plus the @group/@binding
// decorations: Babylon's processor assigns its own bindings, and duplicate attributes
// are a WGSL error. Uniform buffers ship in two shapes — a packed struct block
// (`struct Uniforms { data: array<vec4<f32>, N> }`) and named buffers (a named struct
// or scalar declarations, e.g. `var<uniform> tileOffset: vec2<f32>;`) — and both are
// re-exposed through Babylon's leftover-uniform mechanism by the repack steps below.
// Explicit sampler declarations are dropped: Babylon pairs every texture with its own
// auto-bound `<texture>Sampler` binding, so the repack rewrites sampling calls onto
// those names instead of keeping the raw sampler variables.
function stripRawBindings (source) {
  const bufferTypes = new Set()
  for (const m of source.matchAll(/var<uniform>\s*[A-Za-z_]\w*\s*:\s*([A-Za-z_]\w*)\s*;/g)) bufferTypes.add(m[1])
  let out = source
  // A declaration's span comes from the comment-blanked scan, so a comment inside the
  // body cannot end the struct early and leave a brace behind for Babylon to reject.
  const doomed = structRanges(source).filter(range => bufferTypes.has(range.name) || range.name === 'Uniforms')
  for (let i = doomed.length - 1; i >= 0; i--) {
    let end = doomed[i].end
    while (end < out.length && /\s/.test(out[end])) end++
    if (out[end] === ';') end++
    out = out.slice(0, doomed[i].start) + out.slice(end)
  }
  // The buffer's type may be a named struct or a generic type (`vec3<f32>` in the
  // composite shader): match up to the terminating semicolon, not just a bare word.
  out = out.replace(/(?:@(?:group|binding)\s*\(\s*\w+\s*\)\s*)*var<uniform>\s*\w+\s*:\s*[^;\n]+;/g, '')
  out = out.replace(/(?:@(?:group|binding)\s*\(\s*\w+\s*\)\s*)*var\s+\w+\s*:\s*sampler(?:_comparison)?\s*;/g, '')
  out = out.replace(/@(?:group|binding)\s*\(\s*\w+\s*\)\s*/g, '')
  return out
}

// ---- named uniform buffers --------------------------------------------------
// The packed shape reads `uniforms.data[slot].component`; the named shape reads a
// struct's fields (`uniforms.threshold`) or bare scalar buffers (`tileOffset`).
// Babylon's leftover-uniform mechanism collects every `uniform <name>: <type>;`
// declaration into an automatic uniform buffer exposed as the module var `uniforms`,
// so the repack names each accessed value through that surface.

// Parse the field table of every `struct <Name> { ... }` block. The body comes from the
// comment-blanked scan, so a commented-out field never enters the table and a comment
// that mentions a brace or `array<...>` never truncates it.
function parseStructFields (source) {
  const structs = new Map()
  const clean = stripWgslComments(source)
  for (const range of structRanges(source)) {
    const fields = {}
    for (const line of clean.slice(range.bodyStart, range.bodyEnd).split('\n')) {
      const text = line.trim().replace(/[,;]$/, '')
      const field = /^([A-Za-z_]\w*)\s*:\s*(.+)$/.exec(text)
      if (field) fields[field[1]] = field[2].trim()
    }
    if (Object.keys(fields).length) structs.set(range.name, fields)
  }
  return structs
}

// Parse every `var<uniform> <name>: <Type>;` declaration.
function parseUniformBuffers (source) {
  const buffers = []
  for (const m of source.matchAll(/var<uniform>\s*([A-Za-z_]\w*)\s*:\s*([^;]+);/g)) {
    buffers.push({ name: m[1], type: m[2].trim() })
  }
  return buffers
}

// Map a WGSL uniform type to the setter kind the backend's _bindUniforms dispatches.
// Unknown types return null: the program is rejected instead of silently mispacked.
function setterKindForType (type) {
  const t = type.trim()
  const array = /^array<\s*([^,>]+?)\s*,\s*(\d+)\s*>$/.exec(t)
  if (array) {
    const inner = setterKindForType(array[1])
    return inner ? { kind: inner.kind, length: Number(array[2]) } : null
  }
  const vec = /^vec([234])(?:<f32>|f)$/.exec(t)
  if (vec) return { kind: 'vec' + vec[1] }
  if (/^mat3x3<f32>$/.test(t)) return { kind: 'mat3' }
  if (/^mat4x4<f32>$/.test(t)) return { kind: 'mat4' }
  if (t === 'f32' || t === 'f16') return { kind: 'float' }
  if (t === 'i32' || t === 'u32') return { kind: 'int' }
  if (t === 'bool') return { kind: 'bool' }
  return null
}

// Rewrite named buffer accesses onto Babylon's leftover-uniform surface and collect
// the `uniform <name>: <type>;` declarations the accesses need. A struct buffer's
// `<buf>.<field>` becomes `uniforms.<field>` declared with the struct's field type;
// a scalar buffer's bare `<name>` becomes `uniforms.<name>` declared with the
// buffer's own type. Helper structs keep their bodies: bare-name rewrites run on a
// source with struct bodies stashed out of the way.
function repackNamedUniforms (source, buffers, structs) {
  const declarations = []
  const setterTypes = {}
  const uniformNames = []
  // Field accesses are read from the comment-blanked source: a comment that names a
  // field is documentation, not an access, and must not add a declaration.
  const code = stripWgslComments(source)
  const stash = []
  let out = source
  const ranges = structRanges(source)
  for (let i = ranges.length - 1; i >= 0; i--) {
    const range = ranges[i]
    stash[i] = source.slice(range.start, range.end)
    out = out.slice(0, range.start) + `\u0000${i}\u0000` + out.slice(range.end)
  }
  let unresolved = false
  for (const buf of buffers) {
    const fields = structs.get(buf.type)
    if (fields) {
      // A packed block (`data: array<vec4<f32>, N>`): hand the whole buffer to the
      // packed repack by renaming the buffer var to `uniforms` — the packed path
      // resolves `uniforms.data[slot].component` and rejects dynamic indices itself.
      if (fields.data !== undefined && /^array</.test(fields.data)) {
        if (buf.name !== 'uniforms') {
          out = out.replace(new RegExp(`(?<![\\w.])${buf.name}(?![\\w])`, 'g'), 'uniforms')
        }
        continue
      }
      const useRe = new RegExp(`(?<![\\w.])${buf.name}\\s*\\.\\s*([A-Za-z_][A-Za-z0-9_]*)`, 'g')
      const accessed = new Set()
      let m
      while ((m = useRe.exec(code)) !== null) accessed.add(m[1])
      for (const field of accessed) {
        if (field === 'data') continue // packed-shape territory (repackUniforms)
        const type = fields[field]
        const setter = type === undefined ? null : setterKindForType(type)
        if (!setter) { unresolved = true; continue }
        if (!(field in setterTypes)) {
          setterTypes[field] = setter.kind
          declarations.push(`uniform ${field}: ${type};`)
          uniformNames.push(field)
        }
      }
      if (buf.name !== 'uniforms') {
        out = out.replace(new RegExp(`(?<![\\w.])${buf.name}\\s*\\.\\s*([A-Za-z_][A-Za-z0-9_]*)`, 'g'), 'uniforms.$1')
      }
    } else {
      const setter = setterKindForType(buf.type)
      if (!setter) { unresolved = true; continue }
      if (!(buf.name in setterTypes)) {
        setterTypes[buf.name] = setter.kind
        declarations.push(`uniform ${buf.name}: ${buf.type};`)
        uniformNames.push(buf.name)
      }
      if (buf.name !== 'uniforms') {
        out = out.replace(new RegExp(`(?<![\\w.])${buf.name}(?![\\w])`, 'g'), `uniforms.${buf.name}`)
      }
    }
  }
  out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[Number(i)])
  return { out, declarations, setterTypes, uniformNames, unresolved }
}

// Rewrite every module-level sampling call onto the texture's own auto-bound
// sampler and collect the `var <texture>Sampler: sampler;` declarations Babylon
// pairs with the texture bindings. Sampling inside helpers that thread a sampler
// parameter is left untouched: WGSL forbids sampler parameters, so those sources
// stay exactly as shipped (they cannot compile before or after this transform).
function normalizeSamplers (source) {
  if (/fn\s+\w+\s*\([^)]*:\s*sampler/.test(source)) {
    return { out: source, declarations: [], threaded: true }
  }
  const sampledTextures = new Set()
  const out = source.replace(
    /(textureSample|textureSampleLevel)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*([A-Za-z_][A-Za-z0-9_]*)\s*,/g,
    (raw, fn, tex, smp) => {
      sampledTextures.add(tex)
      const want = `${tex}Sampler`
      return smp === want ? raw : `${fn}(${tex}, ${want},`
    }
  )
  const declarations = []
  for (const tex of sampledTextures) declarations.push(`var ${tex}Sampler: sampler;`)
  return { out, declarations, threaded: false }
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
  // entry is whichever function the @fragment attribute decorates, after any
  // further attributes (`@fragment @invariant fn ...`). Locating and balancing run
  // on the comment-blanked source, so a comment cannot pose as an entry point or
  // unbalance the parameter and body scans; the body text spliced into the output
  // is the original source.
  const clean = stripWgslComments(source)
  const head = /@fragment\b/g
  let match = head.exec(clean)
  let entryIndex = -1
  let parenAt = -1
  while (match) {
    let pos = match.index + match[0].length
    let ok = true
    for (;;) {
      while (pos < clean.length && /\s/.test(clean[pos])) pos++
      if (clean[pos] !== '@') break
      pos++
      while (pos < clean.length && /\w/.test(clean[pos])) pos++
      while (pos < clean.length && /\s/.test(clean[pos])) pos++
      if (clean[pos] === '(') {
        const end = skipBalancedParens(clean, pos)
        if (end < 0) { ok = false; break }
        pos = end
      }
    }
    const signature = ok ? /^fn\s+[A-Za-z_]\w*\s*(?=\()/.exec(clean.slice(pos)) : null
    if (signature) {
      entryIndex = match.index
      parenAt = pos + signature[0].length
      break
    }
    match = head.exec(clean)
  }
  if (entryIndex < 0) return null
  const paramsEnd = skipBalancedParens(clean, parenAt)
  if (paramsEnd < 0) return null
  const params = clean.slice(parenAt + 1, paramsEnd - 1)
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
  let i = paramsEnd
  while (i < clean.length && clean[i] !== '{') i++
  if (i >= clean.length) return null
  const bodyStart = i + 1
  let depth = 1
  i = bodyStart
  while (i < clean.length && depth > 0) {
    const ch = clean[i]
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
  return source.slice(0, entryIndex) +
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
  const buffers = parseUniformBuffers(wgsl)
  const structs = parseStructFields(wgsl)
  let out = stripRawBindings(wgsl)
  out = rewriteFragmentEntry(out)
  if (out === null) return null
  const named = repackNamedUniforms(out, buffers, structs)
  if (named.unresolved) {
    return {
      unsupported: 'unresolvable-named-uniform-access',
      fragment: null,
      uniformTypes: {},
      uniformNames: [],
      samplerNames: []
    }
  }
  out = named.out
  const samplers = normalizeSamplers(out)
  out = samplers.out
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
  // Module scope must declare before use, so the leftover-uniform declarations and
  // the per-texture samplers ride in the preamble ahead of the entry body.
  const lines = [...named.declarations, ...samplers.declarations, ...declarations]
  const preamble = lines.length ? lines.join('\n') + '\n' : ''
  out = 'varying uv: vec2<f32>;\n' + preamble + out
  const mergedTypes = { ...named.setterTypes, ...setterTypes }
  const mergedNames = [...new Set([...named.uniformNames, ...uniformNames])]
  const samplerNames = []
  const textureToken = /var\s+(\w+)\s*:\s*texture_\w+/g
  let samplerMatch
  while ((samplerMatch = textureToken.exec(out)) !== null) samplerNames.push(samplerMatch[1])
  return { fragment: out, uniformTypes: mergedTypes, uniformNames: mergedNames, samplerNames }
}
