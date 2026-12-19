import assert from 'node:assert/strict'
import test from 'node:test'

import { bootEngine } from '../vendor/engine.mjs'
import { PATCHES, applyUpstreamShaderPatches } from '../vendor/upstream-shader-patches.mjs'
import { exportFatGraph } from '../src/compiler/index.js'

test('every upstream shader patch targets a registered effect program and is applied at boot', async () => {
  assert.ok(PATCHES.length > 0, 'the patch list must not be empty')
  const { getEffect } = await bootEngine()
  for (const patch of PATCHES) {
    const effect = getEffect(patch.id)
    assert.ok(effect, `effect ${patch.id} is registered`)
    const shader = effect.shaders && effect.shaders[patch.program]
    const field = patch.field || 'glsl'
    assert.ok(shader && typeof shader[field] === 'string', `${patch.id}/${patch.program} carries ${field} text`)
    // bootEngine applies the patches fail-closed; after a successful boot the loaded
    // shader stage must be exactly the patched (upstream) text, never the pinned engine's.
    assert.equal(shader[field], patch.to, `${patch.id}/${patch.program} carries the patched ${field} text`)
    assert.notEqual(shader[field], patch.from, `${patch.id}/${patch.program} must not carry the pre-sync ${field} text`)
  }
})

test('patched GLSL reaches compiled fat graphs (renderLit3d camera basis)', async () => {
  const fat = await exportFatGraph('search synth3d, render\nnoise3d().renderLit3d(specularIntensity: 2, shininess: 256).write(o0)\nrender(o0)')
  const sources = Object.values(fat.programs).map(p => `${p.glsl || ''}${p.fragment || ''}`).join('\n')
  // 700ac32e: right-handed camera basis — cross(forward, worldUp), not cross(worldUp, forward).
  assert.ok(sources.includes('cross(forward, worldUp)'), 'compiled fat graph embeds the patched renderLit3d camera basis')
  assert.ok(!sources.includes('cross(worldUp, forward)'), 'compiled fat graph no longer embeds the mirrored basis')
})

test('patched GLSL reaches compiled fat graphs (pointsBillboardRender highp sampler2D)', async () => {
  // 3f5775c6: deposit/depthKeys/depthMerge carry 65,536 particle IDs and camera depths
  // through float textures; WebGL's default sampler2D precision is lowp even with
  // highp float, so the upstream GLSL declares `precision highp sampler2D` per stage.
  const fat = await exportFatGraph('search synth, points, render\nnoise().pointsEmit().pointsBillboardRender().write(o0)\nrender(o0)')
  const sources = Object.values(fat.programs).map(p => `${p.glsl || ''}${p.fragment || ''}${p.vertex || ''}`).join('\n')
  assert.ok(sources.includes('precision highp float;\nprecision highp sampler2D;\n\n// Billboard Deposit Vertex'),
    'compiled fat graph embeds the patched deposit vertex stage')
  // depthKeys and depthMerge (compiled twice each: read + write sides of the pass split)
  const depthCount = (sources.match(/precision highp float;\nprecision highp sampler2D;\nprecision highp int;/g) || []).length
  assert.ok(depthCount >= 2, `depthKeys and depthMerge reach compiled graphs (found ${depthCount} depth-stage declarations)`)
})

test('compiled fat graphs carry the billboard deposit mantissa rounding', async () => {
  const fat = await exportFatGraph('search synth, points, render\nnoise().pointsEmit().pointsBillboardRender().write(o0)\nrender(o0)')
  const sources = Object.values(fat.programs).map(p => `${p.glsl || ''}${p.fragment || ''}`).join('\n')
  assert.ok(sources.includes('fragColor = roundMantissa(color);'),
    'compiled fat graph embeds the rounded deposit fragment')
  assert.ok(sources.includes('uintBitsToFloat((floatBitsToUint(color.x) + 0x400u) & 0xFFFFF800u)'),
    'compiled fat graph embeds the fixed-mantissa rounding')
  const { getEffect } = await bootEngine()
  const wgsl = getEffect('render/pointsBillboardRender').shaders.deposit.wgsl
  assert.ok(wgsl.includes('fn roundMantissa(color: vec4f) -> vec4f {'),
    'the deposit WGSL twin carries the matching rounding')
})

test('patched GLSL reaches compiled fat graphs (a1a3fa2a 8-bit quantize)', async () => {
  // glitch: the quantize lands between the glitch() call and the scanlines mix chain.
  const glitchFat = await exportFatGraph('search synth, classicNoisedeck\nnoise(seed: 1, scaleX: 50, scaleY: 50).glitch().write(o0)\nrender(o0)')
  const glitchSources = Object.values(glitchFat.programs).map(p => `${p.glsl || ''}${p.fragment || ''}`).join('\n')
  assert.ok(glitchSources.includes('floor(clamp(color.rgb, 0.0, 1.0) * 255.0 + 0.5) / 255.0'),
    'compiled fat graph embeds the a1a3fa2a glitch 8-bit quantize')

  // crt: the effect color is quantized before the alpha mix with the base sample.
  const crtFat = await exportFatGraph('search synth, filter\nnoise(seed: 1, scaleX: 50, scaleY: 50).crt().write(o0)\nrender(o0)')
  const crtSources = Object.values(crtFat.programs).map(p => `${p.glsl || ''}${p.fragment || ''}`).join('\n')
  assert.ok(crtSources.includes('effectColor8'),
    'compiled fat graph embeds the a1a3fa2a crt 8-bit quantize')
})


test('shape fat graphs use the upstream boolean PRNG sign fold', async () => {
  const fat = await exportFatGraph('search synth\nshape().write(o0)\nrender(o0)')
  const sources = Object.values(fat.programs).map(p => p.glsl || '').join('\n')
  assert.ok(sources.includes('mix(-p * 2.0 + 1.0, p * 2.0, greaterThanEqual(p, vec3(0.0)))'))
  assert.ok(!sources.includes('if (p.x >= 0.0)'))
})

test('patched GLSL reaches compiled fat graphs (filter/feedback hue shift)', async () => {
  const fat = await exportFatGraph('search synth, filter, mixer\nnoise(seed: 1, scaleX: 50, scaleY: 50).feedback().write(o0)\nrender(o0)')
  const sources = Object.values(fat.programs).map(p => `${p.glsl || ''}${p.fragment || ''}`).join('\n')
  assert.ok(sources.includes('float hueShift = pin(-0.05 + divRound(pin(0.1 * (hueRotation + 180.0)), 360.0));'),
    'compiled fat graph embeds the patched feedback hue shift')
  assert.ok(!sources.includes('mod(hsv[0] + map(hueRotation, -180.0, 180.0, -0.05, 0.05), 1.0)'),
    'compiled fat graph no longer embeds the pre-sync hue map')
  assert.ok(sources.includes('rgb = vec3(c, 0.0, x)'),
    'compiled fat graph embeds the wrapped last hue sector (8395d1da)')
  assert.ok(!sources.includes('rgb = vec3(0.0, 0.0, 0.0)'),
    'compiled fat graph no longer renders the unreachable black sector')
})

test('patched GLSL reaches compiled fat graphs (renderLandscape3d edge-tie faces)', async () => {
  // 7f3721e9: a voxel ray that crosses two cell boundaries at one distance shows the
  // first of those faces that the neighbors leave exposed (exposedFace), instead of
  // the first crossed axis in y, x, z order decided inside the march loop.
  const fat = await exportFatGraph('search synth, synth3d, render\n\nnoise(scaleX: 90, scaleY: 90, colorMode: mono, speed: 0).write(o1)\ngradient(type: fourCorners, color1: #006e94, color2: #24e4ff, color3: #bcff46, color4: #efffff).write(o2)\nheightmap3d(heightTex: read(o1), tex: read(o2)).renderLandscape3d(panY: -0.18).write(o0)\nrender(o0)')
  const sources = Object.values(fat.programs).map(p => `${p.glsl || ''}${p.fragment || ''}`).join('\n')
  assert.ok(sources.includes('vec3 exposedFace(ivec3 cell, bvec3 crossed,'),
    'compiled fat graph embeds the patched landscape edge-tie face rule')
  assert.ok(sources.includes('bool voxelOccupied(ivec3 cell)'),
    'compiled fat graph embeds the patched landscape occupancy helper')
  assert.ok(!sources.includes('bvec3 crossed = lessThanEqual(nextT, vec3(distance));'),
    'compiled fat graph no longer decides the face inside the march loop')
})

test('patched GLSL reaches compiled fat graphs (heightmap3d terrain proportions)', async () => {
  // 478f94ea: the terrain keeps the frame's proportions inside the volume's square
  // footprint — terrainSpan/terrainColumn/inTerrain sample each image over a centered span
  // of whole, even column counts from the engine's aspect and aspectInv, and columns
  // outside the terrain are empty.
  const fat = await exportFatGraph('search synth, synth3d, render\n\nnoise(scaleX: 90, scaleY: 90, colorMode: mono, speed: 0).write(o1)\ngradient(type: fourCorners, color1: #006e94, color2: #24e4ff, color3: #bcff46, color4: #efffff).write(o2)\nheightmap3d(heightTex: read(o1), tex: read(o2)).renderLandscape3d(panY: -0.18).write(o0)\nrender(o0)')
  const sources = Object.values(fat.programs).map(p => `${p.glsl || ''}${p.fragment || ''}`).join('\n')
  assert.ok(sources.includes('ivec2 terrainSpan() {'),
    'compiled fat graph embeds the patched terrain span rule')
  assert.ok(sources.includes('bool inTerrain(ivec2 column)'),
    'compiled fat graph embeds the patched terrain occupancy helper')
  assert.ok(!sources.includes('ivec2 image = ivec2(column.x, volumeSize - 1 - column.y);'),
    'compiled fat graph no longer maps the image across the whole footprint')
})

test('patched composite WGSL guards the psychedelic 2 blend mode on the Babylon WebGPU path', async () => {
  const fat = await exportFatGraph('search synth, classicNoisedeck\nnoise(seed: 1).write(o0)\nnoise(seed: 2).composite(tex: o0, blendMode: 43).write(o1)\nrender(o1)')
  const pass = fat.passes.find(p => p.effectFunc === 'composite')
  const spec = fat.programs[pass.program]
  assert.ok(spec.wgsl.includes('} else if (blendMode == 15) {'),
    'compiled fat graph embeds the guarded composite WGSL branch')
  assert.ok(!spec.wgsl.includes('// psychedelic 2 (blendMode == 15)'),
    'compiled fat graph does not carry the pre-sync composite WGSL comment')
  const { buildBabylonWGSLFragment } = await import('../src/runtime/wgslPrograms.js')
  const built = buildBabylonWGSLFragment(spec.wgsl, spec.uniformLayout)
  assert.ok(built && !built.unsupported, 'the composite WGSL repacks for Babylon')
  assert.ok(built.fragment.includes('} else if (uniforms.blendMode == 15) {'),
    'the Babylon fragment keeps the blendMode guard')
})

test('the composite WGSL patch replaces only its wgsl field and rejects drifted text', () => {
  const patch = PATCHES.find(p => p.id === 'classicNoisedeck/composite' && p.program === 'composite' && p.field === 'wgsl')
  assert.ok(patch, 'composite WGSL patch is registered')
  const applied = { shaders: { composite: { glsl: 'pinned glsl', wgsl: patch.from } } }
  applyUpstreamShaderPatches(patch.id, applied)
  assert.equal(applied.shaders.composite.wgsl, patch.to)
  assert.equal(applied.shaders.composite.glsl, 'pinned glsl')
  const drifted = { shaders: { composite: { glsl: 'pinned glsl', wgsl: 'drifted wgsl text' } } }
  assert.throws(() => applyUpstreamShaderPatches(patch.id, drifted), /\/wgsl: vendored shader text matches neither/)
  assert.equal(drifted.shaders.composite.wgsl, 'drifted wgsl text')
})
