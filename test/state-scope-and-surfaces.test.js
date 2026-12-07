import assert from 'node:assert/strict'
import test from 'node:test'
import { BabylonBackend } from '../src/runtime/babylonBackend.js'
import { NoisemakerRenderer, reconstructGraph } from '../src/runtime/renderer.js'

function makeMockBackend () {
  const backend = Object.create(BabylonBackend.prototype)
  backend.textures = new Map()
  backend.programs = new Map()
  backend.uniformBuffers = new Map()
  backend._defaultTexture = { kind: 'default' }
  backend._rawFbos = new Map()
  backend.gl = { deleteFramebuffer () {} }
  return backend
}

test('_resolveInput and _triCount strip both _chain_N and _id_<identity>@<op> suffixes', () => {
  const backend = makeMockBackend()
  const meshThin = { kind: 'mesh-positions' }
  backend.textures.set('global_mesh0_positions', { thin: meshThin, width: 16, height: 8 })

  assert.equal(backend._resolveInput('global_mesh0_positions_chain_0', {}), meshThin)
  assert.equal(backend._triCount({ count: 'input', inputs: { meshPositions: 'global_mesh0_positions_chain_0' } }, {}), 128)

  const scopedId = "global_mesh0_positions_id_part/hero'1@render.meshLoader"
  assert.equal(backend._resolveInput(scopedId, {}), meshThin)
  assert.equal(backend._triCount({ count: 'input', inputs: { meshPositions: scopedId } }, {}), 128)

  // Scoped state textures with distinct element ids stay isolated
  const ownThin = { kind: 'ca2d' }
  backend.textures.set('global_state_id_ca2d@synth.cellularAutomata', { thin: ownThin, width: 64, height: 64 })
  assert.equal(backend._resolveInput('global_state_id_ca2d@synth.cellularAutomata', {}), ownThin)
  assert.equal(backend._resolveInput('global_state_id_ca3d@synth3d.cellularAutomata3d', {}), backend._defaultTexture)
})

test('BabylonBackend.moveTexture relocates texture records cleanly', () => {
  const backend = makeMockBackend()
  const rec = { thin: { kind: 'media' }, width: 32, height: 24 }
  backend.textures.set('imageTex_step_0', rec)

  const targetKey = 'id_hero@synth.media_imageTex'
  assert.equal(backend.moveTexture('imageTex_step_0', targetKey), true)
  assert.equal(backend.textures.has('imageTex_step_0'), false)
  assert.equal(backend.textures.get(targetKey), rec)

  assert.equal(backend.moveTexture('missing', 'other'), false)
  assert.equal(backend.moveTexture(targetKey, targetKey), false)
})

test('_bindInputs binds inherited pointsEmit heightTex/diffuseTex and defaults omitted samplers', () => {
  const backend = makeMockBackend()
  const xyz = { kind: 'xyz' }
  const height = { kind: 'height' }
  const diffuse = { kind: 'diffuse' }
  backend.textures.set('global_xyz_id_emit@render.pointsEmit', { thin: xyz, width: 16, height: 16 })
  backend.textures.set('tex_height_0', { thin: height, width: 64, height: 64 })
  backend.textures.set('tex_diffuse_0', { thin: diffuse, width: 64, height: 64 })

  const bound = {}
  const effect = { setTexture (name, tex) { bound[name] = tex } }
  const prog = { samplerSet: new Set(['xyzTex', 'heightTex', 'diffuseTex', 'unusedTex']) }

  backend._bindInputs({
    inputs: {
      xyzTex: 'global_xyz_id_emit@render.pointsEmit',
      heightTex: 'tex_height_0',
      diffuseTex: 'tex_diffuse_0',
    },
  }, prog, effect, { surfaces: {} })

  assert.equal(bound.xyzTex, xyz)
  assert.equal(bound.heightTex, height)
  assert.equal(bound.diffuseTex, diffuse)
  assert.equal(bound.unusedTex, backend._defaultTexture)
})

test('reconstructGraph preserves elementKeys, stepStateKeys, mediaSteps, and shaders edition', () => {
  const fat = {
    id: 'g1',
    source: 'search synth\nshaders 1.0\nnoise().write(o0)',
    shaders: '1.0',
    renderSurface: 'o0',
    passes: [],
    programs: {},
    textures: {},
    elementKeys: { hero: { op: 'synth.cellularAutomata', key: 'id_hero@synth.cellularAutomata', state: { global_state: 'global_state_id_hero@synth.cellularAutomata' } } },
    stepStateKeys: { 0: { op: 'synth.cellularAutomata', state: { global_state: 'global_state_id_hero@synth.cellularAutomata' } } },
    mediaSteps: [{ stepIndex: 0, textureId: 'id_hero@synth.media_imageTex' }],
  }
  const graph = reconstructGraph(fat)
  assert.equal(graph.shaders, '1.0')
  assert.deepEqual(graph.elementKeys, fat.elementKeys)
  assert.deepEqual(graph.stepStateKeys, fat.stepStateKeys)
  assert.deepEqual(graph.mediaSteps, fat.mediaSteps)
})

test('NoisemakerRenderer exposes keyOf, stateKeysOf, and moveState forwarding to active pipeline', () => {
  const moved = []
  const host = Object.create(NoisemakerRenderer.prototype)
  host.pipeline = null
  assert.equal(host.keyOf('hero', 'global_state'), null)
  assert.equal(host.stateKeysOf(0), null)
  assert.equal(host.moveState('a', 'b'), false)

  host.pipeline = {
    graph: {
      elementKeys: {
        hero: {
          op: 'synth.cellularAutomata',
          key: 'id_hero@synth.cellularAutomata',
          state: { global_state: 'global_state_id_hero@synth.cellularAutomata' },
        },
      },
      stepStateKeys: {
        0: {
          op: 'synth.cellularAutomata',
          state: { global_state: 'global_state_id_hero@synth.cellularAutomata' },
        },
      },
    },
    moveState (fromKey, toKey) {
      moved.push([fromKey, toKey])
      return true
    },
  }
  assert.equal(host.keyOf('hero', 'global_state'), 'global_state_id_hero@synth.cellularAutomata')
  assert.equal(host.keyOf('hero', 'absent'), null)
  assert.deepEqual(host.stateKeysOf(0), { global_state: 'global_state_id_hero@synth.cellularAutomata' })
  assert.equal(host.stateKeysOf(7), null)
  assert.equal(host.moveState('fromKey', 'toKey'), true)
  assert.deepEqual(moved, [['fromKey', 'toKey']])
})

test('_bindInputs skips internal __copySrc passes so copyTexture src binding is not overwritten', () => {
  const backend = Object.create(BabylonBackend.prototype)
  backend._defaultTexture = { id: 'default-black' }
  const bound = []
  const effect = { setTexture (name, tex) { bound.push([name, tex]) } }
  const prog = { samplerSet: new Set(['src']) }
  backend._bindInputs({ __copySrc: { id: 'real-src' }, __copyScale: [1, 1] }, prog, effect, {})
  assert.deepEqual(bound, [], '__copySrc pass must keep its onApplyObservable src texture')
})
