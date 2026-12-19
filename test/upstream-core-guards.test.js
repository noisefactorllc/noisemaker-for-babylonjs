import assert from 'node:assert/strict'
import test from 'node:test'
import { bootEngine } from '../vendor/engine.mjs'

await bootEngine()
const { getTagDefinition, getUniformCategory } = await import('../vendor/noisemaker/noisemaker-shaders-core.esm.js')

test('getTagDefinition returns null for inherited property names', () => {
  for (const name of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    assert.equal(getTagDefinition(name), null, name)
  }
})

test('getTagDefinition returns the registered definition for a tag id', () => {
  const tag = getTagDefinition('color')
  assert.equal(tag?.id, 'color')
})

test('getUniformCategory keeps a non-empty string category and falls back otherwise', () => {
  assert.equal(getUniformCategory({ ui: { category: 'filter' } }), 'filter')
  assert.equal(getUniformCategory({ ui: { category: 7 } }), 'general')
  assert.equal(getUniformCategory({ ui: { category: '' } }), 'general')
  assert.equal(getUniformCategory(undefined), 'general')
})
