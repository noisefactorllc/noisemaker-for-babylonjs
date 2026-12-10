// upstream-shader-patches.mjs — port-owned GLSL patches for the vendored engine.
//
// This port consumes the PUBLISHED engine pinned in vendor/fetch.sh.
// The guards below retain the earlier 1.0.271 shader sources.
// Upstream noisemaker 5976b7a6..a1a3fa2a changed the WebGL2 GLSL of the
// effects listed below (commit map):
//
//   classicNoisedeck/effects   1fa59423/d6c1f98b/49182caa/eaa0caeb/247f452b (relaxed-math
//                              pinning: value-exact min/max evaluation-order clamps,
//                              Newton-Raphson-pinned reciprocals, zoom-blur tap-chain
//                              ordering) + 07bc0cb3 (vertical mirror keeps the named half)
//   classicNoisedeck/noise     00fb941c (simplex dot clamps stop backend fma contraction;
//                              Newton-Raphson-pinned normalization divide)
//   filter/flipMirror          f496735d (vertical mirror modes keep the named half)
//   filter/glyphMap            c5d26740 (glyph rows drawn upright: row 0 is the top row)
//   points/heightGrid          6b2d5d6d (image top row at -Z so top-down views are not mirrored)
//   render/render3d            700ac32e (right-handed camera basis, -X light direction)
//   render/renderLit3d         78760b45 (right-handed camera basis, unmirrored light/rotation)
//   render/pointsBillboardRender 3f5775c6 (deposit/depthKeys/depthMerge declare `precision
//                              highp sampler2D` — the 65,536 particle IDs and camera depths
//                              routed through float textures need highp samplers; WebGL's
//                              default sampler2D precision is lowp even with highp float)
//   synth3d/fractal3d          10001d79 (volume atlas built the same for every screen tile)
//
// The range's other work does not reach this port: 38064f6c only trims dead Shape3D
// color-mode UI strings that no shipped artifact here carries, and the rest is
// WebGPU/WGSL work (this port has no WebGPU backend).
//
// Range 3f5775c6..a1a3fa2a (the published 1.0.292 engine carries the same GLSL):
//   classicNoisedeck/glitch      a1a3fa2a (8-bit quantize of the glitch color before the
//                                scanlines/snow/rainbow mix chain)
//   filter/crt                   a1a3fa2a (8-bit quantize of the CRT effect color before the
//                                alpha mix with the base sample)
// The range's remaining work stays with the pinned engine bundle: deprecated
// parameter-alias retirement in the effect definitions and the lang, and the WGSL
// twins of the GLSL edits above.
//
// The 1.0.299..1.0.306 engines include the runtime fixes for persistent/feedback
// surfaces, storage writes and numeric allocation defaults. The 1.0.306 shaders
// already match the targets below — including the synth/media tiled-sampling guard,
// whose published GLSL equals its `to` text — so patch application is a guarded
// no-op for the current pin. The 1.0.309 engine (build 12751c78) carries the same
// GLSL for every program guarded below (verified segment-by-segment against the
// published bundles), so the guards stay no-ops at that pin too; its points bundles
// add the agent base-color MRT attachment and the fieldTex->heightTex rename with
// the lang param-alias registry, which the pinned bundle supplies directly. The
// 1.0.310 engine (build 32d8d3e6) changes no guarded GLSL — its points bundles only
// default each behavior's base-color memory to 256 when stateSize is a function —
// so the guards stay no-ops at this pin as well (test/upstream-shader-patches.test.js
// re-checks every guarded segment against the published bundle at boot). The 1.0.311
// engine (build 321c5f85) changes no guarded GLSL. The 1.0.312 engine (build d0ed94ae)
// folds prng()'s per-component sign through mix()/greaterThanEqual() instead of float
// ternaries in classicNoisedeck/noise — frames are unchanged, and upstream's noise GLSL
// otherwise already equals this file's `to` target, so the noise guard's `to` now holds
// the published 1.0.312 text and application stays a guarded no-op at this pin.
// The 1.0.321 (build 67d6e44c) and 1.0.323 (build 7153bec4) engines change no guarded GLSL:
// 1.0.321 stops disposed canvas renderers from restarting after context loss, and 1.0.323
// rebuilds on a fresh canvas when the WebGPU device is lost — renderer lifecycle only — so
// the guards stay no-ops at this pin (test/upstream-shader-patches.test.js re-checks every
// guarded segment against the published bundle at boot).
// The 1.0.324..1.0.328 engines (the 7153bec4..71771987 sync range) change no guarded GLSL
// either. 1.0.325 fixes synth/polygon's zero-smoothing edge: the published GLSL and WGSL now
// take the hard-edge limit of the smoothstep directly; that effect is not guarded, the
// published bundle carries the new shaders, and their WebGL2 output is byte-identical to the
// old smoothing path. 1.0.327/1.0.328 rework the canvas texture upload so the engine never
// asks a source canvas for a context (the caller passes the 2D context it already holds) and
// a canvas with no context uploads as transparent black — runtime only. The guards stay
// no-ops at this pin (test/upstream-shader-patches.test.js re-checks every guarded segment
// against the published bundle at boot).
// The 1.0.329..1.0.336 engines (the 71771987..7aa54b54 sync range) change no guarded GLSL
// either. 1.0.336 hashes filter/scatter's jitter in integers (PCG3D on the integer pixel and
// seed, nearest-texel fetch) so both upstream backends agree; that effect is not guarded and
// the published bundle carries the new shaders. 1.0.329..1.0.335 change only the demo, the
// test runner and the vendored harness. The guards stay no-ops at this pin.
// The 1.0.355 engine (build 7f3721e9) carries the renderLandscape3d edge-tie target directly.
// The 1.0.356 engine (build 75027859, upstream 75027859) adds the aspectInv uniform and the
// aspect-driven grid depth to points/heightGrid's agent GLSL, so the height grid keeps the
// frame's proportions on a frame that is not square. The heightGrid guard's `to` now holds
// that published text and application stays a guarded no-op at this pin (the square-frame
// output is unchanged; the WGSL twin is out of scope — this port has no WebGPU backend).
// Recognized older shader sources are patched before registration by vendor/engine.mjs.
//
// Tile sync d0727f90/6cb1a3c3: full-image sampling and zoom tap bounds in
// classicNoisedeck/effects; glyphMap detects the origin tile from image dimensions.
// The runtime now supplies invFullResolution and aspectInv directly.
//
// Application is fail-closed per program: from -> to, no-op when already to, and a hard
// error when the vendored GLSL matches neither (the pin moved without this file being
// updated, or the engine artifact drifted).

export const PATCHES = []

// Apply every patch registered for `id` to a freshly loaded mini-bundle instance.
// Mutates instance.shaders[program] in place (the `glsl` string by default, or the
// `field` stage — e.g. `vertex` for multi-stage programs like deposit) before
// registerEffect runs.
export function applyUpstreamShaderPatches (id, instance) {
  for (const patch of PATCHES) {
    if (patch.id !== id) continue
    const shader = instance.shaders && instance.shaders[patch.program]
    if (!shader) {
      throw new Error(`upstream shader patch ${id}/${patch.program}: program missing from the loaded mini-bundle`)
    }
    const target = shader[patch.field || 'glsl']
    if (typeof target !== 'string') {
      throw new Error(`upstream shader patch ${id}/${patch.program}${patch.field ? `/${patch.field}` : ''}: does not carry GLSL text on the loaded mini-bundle`)
    }
    if (target === patch.to) continue // already carries the upstream GLSL
    if (target !== patch.from) {
      throw new Error(`upstream shader patch ${id}/${patch.program}${patch.field ? `/${patch.field}` : ''}: vendored GLSL matches neither the pinned revision nor the patched target — refresh this file against vendor/fetch.sh's engine`)
    }
    shader[patch.field || 'glsl'] = patch.to
  }
}
