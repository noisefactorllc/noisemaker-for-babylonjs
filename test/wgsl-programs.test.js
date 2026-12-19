import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FULLSCREEN_VS_WGSL, COPY_FRAGMENT_WGSL, buildBabylonWGSLFragment, extractPackedLayout } from '../src/runtime/wgslPrograms.js'

// A raw WGSL fragment in the shape the effect bundles ship: packed uniform block,
// @group/@binding decorations, helper functions with their own returns, and a
// fragment entry that carries the builtin position and returns the pixel color.
const RAW_NOISE_LIKE = `// raw effect wgsl
struct Uniforms {
    data : array<vec4<f32>, 5>,
};
@group(0) @binding(0) var<uniform> uniforms : Uniforms;

var<private> resolution : vec2<f32>;
var<private> seed : f32;
var<private> octaves : i32;
var<private> ridges : bool;

fn helper(v : f32) -> f32 {
    if (v > 0.5) { return 1.0; }
    return 0.0;
}

@fragment fn main(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    resolution = uniforms.data[0].xy;
    seed = uniforms.data[1].z;
    octaves = i32(uniforms.data[2].w);
    ridges = uniforms.data[3].x > 0.5;
    var st = position.xy + vec2<f32>(helper(seed), 0.0);
    var color = vec4<f32>(st, 0.0, 1.0);
    return color;
}
`

const RAW_LAYOUT = {
  resolution: { slot: 0, components: 'xy' },
  seed: { slot: 1, components: 'z' },
  octaves: { slot: 2, components: 'w' },
  ridges: { slot: 3, components: 'x' }
}

test('buildBabylonWGSLFragment strips the raw uniform block and binding decorations', () => {
  const built = buildBabylonWGSLFragment(RAW_NOISE_LIKE, RAW_LAYOUT)
  assert.ok(built && !built.unsupported, 'transform succeeds')
  assert.ok(!built.fragment.includes('struct Uniforms'))
  assert.ok(!built.fragment.includes('var<uniform>'))
  assert.ok(!built.fragment.includes('@group('))
  assert.ok(!built.fragment.includes('@binding('))
})

test('buildBabylonWGSLFragment repacks data accesses through the uniformLayout and derives setter types', () => {
  const built = buildBabylonWGSLFragment(RAW_NOISE_LIKE, RAW_LAYOUT)
  assert.ok(built.fragment.includes('resolution = uniforms.resolution;'))
  assert.ok(built.fragment.includes('seed = uniforms.seed;'))
  assert.ok(built.fragment.includes('octaves = i32(uniforms.octaves);'))
  assert.ok(built.fragment.includes('ridges = uniforms.ridges > 0.5;'))
  assert.equal(built.uniformTypes.resolution, 'vec2')
  assert.equal(built.uniformTypes.seed, 'float')
  assert.equal(built.uniformTypes.octaves, 'int')
  assert.equal(built.uniformTypes.ridges, 'float')
  assert.ok(built.uniformNames.includes('octaves'))
})

test('buildBabylonWGSLFragment maps any builtin position parameter name (fragCoord) to fragmentInputs.position', () => {
  // cellularAutomata/mnca name the builtin parameter fragCoord, not position.
  const raw = `@fragment fn main(@builtin(position) fragCoord: vec4<f32>) -> @location(0) vec4<f32> {
    let globalCoord = fragCoord.xy + vec2<f32>(1.0, 2.0);
    let base: vec2<i32> = vec2<i32>(i32(fragCoord.x), i32(fragCoord.y));
    var color = vec4<f32>(globalCoord, f32(base.x), 1.0);
    return color;
}
`
  const built = buildBabylonWGSLFragment(raw, null)
  assert.ok(built && !built.unsupported, 'transform succeeds')
  assert.ok(built.fragment.includes('let globalCoord = fragmentInputs.position.xy + vec2<f32>(1.0, 2.0);'))
  assert.ok(built.fragment.includes('i32(fragmentInputs.position.x)'))
  assert.ok(!built.fragment.includes('fragCoord'))
})

test('buildBabylonWGSLFragment maps a whole-slot vec4 access through the derived layout', () => {
  // cellularAutomata caFb reads a whole slot: `let bornMask0: vec4<f32> = uniforms.data[2];`
  const raw = `@fragment fn main(@builtin(position) fragCoord: vec4<f32>) -> @location(0) vec4<f32> {
    let bornMask0: vec4<f32> = uniforms.data[2];
    var color = vec4<f32>(bornMask0.xyz, 1.0);
    return color;
}
`
  const built = buildBabylonWGSLFragment(raw, null)
  assert.ok(built && !built.unsupported, 'transform succeeds')
  assert.ok(built.fragment.includes('let bornMask0: vec4<f32> = uniforms.bornMask0;'))
  assert.equal(built.uniformTypes.bornMask0, 'vec4')
})

test('buildBabylonWGSLFragment repacks a named struct buffer that is not named uniforms', () => {
  // e.g. the 3D effects declare `var<uniform> u: Uniforms;` and read u.volumeSize etc.
  const raw = `struct Uniforms {
    volumeSize: i32,
    aspect: f32,
}
@group(0) @binding(0) var<uniform> u: Uniforms;
@fragment fn main(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    let a = u.volumeSize;
    let b = u.aspect;
    return vec4<f32>(f32(a) * b, 0.0, 0.0, 1.0);
}
`
  const built = buildBabylonWGSLFragment(raw, null)
  assert.ok(built && !built.unsupported, 'transform succeeds')
  assert.ok(built.fragment.includes('uniform volumeSize: i32;'))
  assert.ok(built.fragment.includes('uniform aspect: f32;'))
  assert.ok(built.fragment.includes('let a = uniforms.volumeSize;'))
  assert.ok(built.fragment.includes('let b = uniforms.aspect;'))
  assert.equal(built.uniformTypes.volumeSize, 'int')
  assert.equal(built.uniformTypes.aspect, 'float')
  assert.ok(!built.fragment.includes('$'), 'no stray replacement token remains')
})

test('buildBabylonWGSLFragment ignores comments when it scans struct fields', () => {
  // A comment may mention braces, an `array<...>` field, or a field that does not
  // exist. The struct scan runs on the comment-blanked source, so none of it reaches
  // the layout and none of it truncates the declaration (upstream webgpu.js strips
  // WGSL comments before it parses a struct byte layout).
  const raw = `struct Params {
    // (gain, bias) pairs stay in this slot: { x: gain, y: bias }
    gain: f32,
    // shadow: array<vec4<f32>, 4>,  -- commented-out field, not part of the block
    bias: f32,
}
@group(0) @binding(0) var<uniform> params: Params;
@fragment fn main(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    return vec4<f32>(params.gain, params.bias, 0.0, 1.0);
}
`
  const built = buildBabylonWGSLFragment(raw, null)
  assert.ok(built && !built.unsupported, 'transform succeeds')
  assert.ok(built.fragment.includes('uniform gain: f32;'))
  assert.ok(built.fragment.includes('uniform bias: f32;'))
  assert.ok(!built.fragment.includes('shadow'), 'a commented-out field declares nothing')
  assert.ok(!built.fragment.includes('struct Params'), 'the declaration is removed whole')
  assert.ok(!built.fragment.includes('params.gain'), 'accesses go through the repacked names')
})

test('buildBabylonWGSLFragment ignores a commented-out fragment entry', () => {
  // The entry scan runs on the comment-blanked source, so a comment that mentions
  // `@fragment fn ...` cannot capture the rewrite from the real entry point.
  const raw = `// @fragment fn oldEntry(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> { return vec4<f32>(0.0); }
/* @fragment fn alsoOld(position: vec4<f32>) -> @location(0) vec4<f32> { return vec4<f32>(1.0); } */
@fragment fn realEntry(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    return vec4<f32>(position.xy, 0.0, 1.0);
}
`
  const built = buildBabylonWGSLFragment(raw, null)
  assert.ok(built && !built.unsupported, 'transform succeeds')
  assert.ok(built.fragment.includes('fragmentInputs.position.xy'))
  assert.equal(built.fragment.match(/fn main\(input: FragmentInputs\)/g).length, 1)
})

test('buildBabylonWGSLFragment strips a generic-typed scalar uniform buffer (the composite shader shape)', () => {
  // classicNoisedeck/composite declares `var<uniform> inputColor : vec3<f32>;` —
  // the buffer type carries a generic parameter, so a bare-word type match would
  // leave the raw declaration in Babylon's dialect, where it does not belong.
  const raw = `@group(0) @binding(0) var samp : sampler;
@group(0) @binding(1) var inputTex : texture_2d<f32>;
@group(0) @binding(3) var<uniform> inputColor : vec3<f32>;
@group(0) @binding(4) var<uniform> blendMode : i32;
@fragment fn main(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    let c = textureSample(inputTex, samp, position.xy * 0.5) * inputColor + vec4<f32>(f32(blendMode));
    return c;
}
`
  const built = buildBabylonWGSLFragment(raw, null)
  assert.ok(built && !built.unsupported, 'transform succeeds')
  assert.ok(!built.fragment.includes('var<uniform>'), 'no raw uniform declaration remains')
  assert.ok(!built.fragment.includes('@group('))
  assert.ok(built.fragment.includes('uniform inputColor: vec3<f32>;'))
  assert.ok(built.fragment.includes('uniform blendMode: i32;'))
  assert.ok(built.fragment.includes('textureSample(inputTex, inputTexSampler,') ||
    built.fragment.includes('textureSample(inputTex, samp,'))
  assert.ok(built.fragment.includes('* uniforms.inputColor'))
  assert.ok(built.fragment.includes('f32(uniforms.blendMode)'))
  assert.equal(built.uniformTypes.inputColor, 'vec3')
  assert.equal(built.uniformTypes.blendMode, 'int')
})

test('buildBabylonWGSLFragment rewrites only the fragment entry: helpers keep their returns', () => {
  const built = buildBabylonWGSLFragment(RAW_NOISE_LIKE, RAW_LAYOUT)
  assert.ok(built.fragment.includes('fn main(input: FragmentInputs) -> FragmentOutputs'))
  assert.ok(built.fragment.includes('fragmentInputs.position.xy'))
  assert.ok(built.fragment.includes('return 1.0;'), 'helper early return stays a return')
  assert.ok(built.fragment.includes('fragmentOutputs.color = color; return fragmentOutputs;'))
  assert.ok(built.fragment.includes('varying uv: vec2<f32>;'))
})

test('buildBabylonWGSLFragment detects texture samplers and rejects unknown shapes', () => {
  const raw = `@group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var srcSampler: sampler;
@fragment fn main(in: FragmentInput) -> @location(0) vec4<f32> {
    let uv = vec2<f32>(in.uv.x, 1.0 - in.uv.y);
    return textureSample(src, srcSampler, uv);
}
`
  const built = buildBabylonWGSLFragment(raw, null)
  assert.ok(built && !built.unsupported, 'transform succeeds')
  assert.deepEqual(built.samplerNames, ['src'])
  assert.ok(built.fragment.includes('input.uv'))
  assert.ok(built.fragment.includes('fragmentOutputs.color = textureSample(src, srcSampler, uv); return fragmentOutputs;'))
  assert.ok(!('uniform' in built.uniformTypes))
  assert.equal(buildBabylonWGSLFragment('fn main() { }', null), null)
  assert.equal(buildBabylonWGSLFragment('', null), null)
})

test('buildBabylonWGSLFragment rejects a program whose packed accesses cannot be named', () => {
  // A dynamic slot index has no uniform-buffer equivalent.
  const raw = `@fragment fn main(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    let pack = uniforms.data[base + pair];
    return vec4<f32>(pack.xy, 0.0, 1.0);
}
`
  const built = buildBabylonWGSLFragment(raw, null)
  assert.ok(built && built.unsupported === 'dynamic-packed-uniform-access')
})

test('the WGSL fullscreen vertex and copy fragment declare the Babylon dialect shapes', () => {
  assert.ok(FULLSCREEN_VS_WGSL.includes('attribute position: vec2<f32>;'))
  assert.ok(FULLSCREEN_VS_WGSL.includes('varying uv: vec2<f32>;'))
  assert.ok(FULLSCREEN_VS_WGSL.includes('vertexOutputs.position = vec4<f32>(vertexInputs.position, 0.0, 1.0);'))
  assert.ok(COPY_FRAGMENT_WGSL.includes('textureLoad(src, vec2<i32>(floor(fragmentInputs.position.xy * uniforms.uScale)), 0);'))
})

test('every vendored bundle WGSL either repacks fully or is rejected with the structured diagnostic', async () => {
  // Real bundle sources, no fixtures: import every effect bundle and transform
  // each fragment-style WGSL with the layout derived from its own unpack
  // statements. The invariant: no silent corruption — a program either comes out
  // fully repacked, or the transform reports it unsupported.
  const { readdirSync } = await import('node:fs')
  const base = 'vendor/noisemaker/effects'
  let checked = 0
  for (const dir of readdirSync(base, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue
    for (const f of readdirSync(base + '/' + dir.name)) {
      if (!f.endsWith('.js')) continue
      const mod = await import(new URL(`../${base}/${dir.name}/${f}`, import.meta.url).href)
      const def = mod.default
      if (!def || !def.shaders) continue
      for (const [prog, sh] of Object.entries(def.shaders)) {
        if (!sh || typeof sh.wgsl !== 'string' || !sh.wgsl) continue
        if (!/@fragment/.test(sh.wgsl)) continue // compute-style sources are not fragment programs
        checked++
        const derived = extractPackedLayout(sh.wgsl)
        const built = buildBabylonWGSLFragment(sh.wgsl, derived)
        assert.ok(built, `transform returns a result for ${dir.name}/${f} ${prog}`)
        if (built.unsupported) {
          // The rejection must be justified: the source keeps a packed access the
          // layout cannot name (dynamic indices or uncovered slots), or a named
          // array uniform buffer whose dynamic element reads have no Babylon
          // leftover-uniform equivalent.
          const stripped = sh.wgsl.replace(/^\s*\/\/.*$/gm, '')
          const packed = /\b[A-Za-z_]\w*\s*\.\s*data\s*\[/.test(stripped)
          const namedArray = /var<uniform>\s*\w+\s*:\s*array</.test(stripped)
          assert.ok(packed || namedArray, `${dir.name}/${f} ${prog} rejection is justified`)
        } else {
          const codeOnly = built.fragment.split('\n').filter(l => !l.trim().startsWith('//')).join('\n')
          assert.ok(!/uniforms\s*\.\s*data/.test(codeOnly), `no packed refs remain in ${dir.name}/${f} ${prog}`)
          assert.ok(built.fragment.includes('fn main(input: FragmentInputs) -> FragmentOutputs'))
        }
      }
    }
  }
  assert.ok(checked > 250, `checked real bundle programs, got ${checked}`)
})

test('the compiled noise program (real pipeline spec with uniformLayout) repacks fully', async () => {
  const { bootEngine } = await import('../vendor/engine.mjs')
  const { compileGraph } = await bootEngine()
  const fs = await import('node:fs')
  const dsl = fs.readFileSync('parity/programs/noise.dsl', 'utf8')
  const graph = compileGraph(dsl)
  const spec = graph.programs['node_0_noise__LOOP_OFFSET_300__NOISE_TYPE_10']
  assert.ok(spec.wgsl, 'the compiled program carries a WGSL source')
  const built = buildBabylonWGSLFragment(spec.wgsl, spec.uniformLayout)
  assert.ok(built && !built.unsupported, 'the noise program repacks fully')
  const codeOnly = built.fragment.split('\n').filter(l => !l.trim().startsWith('//')).join('\n')
  assert.ok(!/uniforms\s*\.\s*data/.test(codeOnly), 'no packed refs remain in code')
  assert.equal(built.uniformTypes.octaves, 'int')
  assert.equal(built.uniformTypes.seed, 'float')
  assert.equal(built.uniformTypes.resolution, 'vec2')
  assert.equal(built.uniformNames.length, 14)
})
