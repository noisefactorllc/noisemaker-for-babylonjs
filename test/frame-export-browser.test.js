import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ensurePlaywrightBrowsersPath } from './browser-launch.mjs'
import { chromium } from 'playwright'

import { exportFatGraph } from '../tools/export-fat-graph.mjs'
import { ensureBundle, INDEX_HTML, ROOT } from '../parity/render-candidate.mjs'
import { exportDisplayP3 } from '../src/runtime/displayP3Conversion.js'

// ANGLE's Metal backend exists only on macOS. On Linux the metal switch falls back
// through a path that never signals GL fence syncs or fills pixel-pack buffers, so the
// async frame-export queue stalls with no GL error; the SwiftShader GL path (the same
// driver parity/render-batch.mjs uses for non-macOS sweeps) completes it.
const LAUNCH_ARGS = process.platform === 'darwin'
  ? ['--disable-gpu-sandbox', '--use-angle=metal']
  : ['--disable-gpu-sandbox', '--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader']

test('Babylon frame export matches synchronous top-down pixels in a real WebGL2 context', async () => {
  await ensureBundle(false)
  const fat = await exportFatGraph(readFileSync(join(ROOT, 'parity/programs/noise.dsl'), 'utf8'))
  const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS })

  try {
    const page = await browser.newPage()
    await page.goto(pathToFileURL(INDEX_HTML).href)
    await page.waitForFunction(() => window.nmReady === true, { timeout: 30000 })
    const result = await page.evaluate(
      async ({ fat }) => window.nmRunFrameExport(fat, { size: 16, time: 0.25, frames: 8 }),
      { fat }
    )

    assert.equal(result.width, 16)
    assert.equal(result.height, 16)
    assert.equal(result.rowStride, 64)
    assert.equal(result.timestamp, 1000)
    assert.deepEqual(result.exported, result.synchronous)
    assert.ok(result.stats.accepted >= 1)
    assert.ok(result.stats.completed >= 1)
    assert.equal(result.stats.failed, 0)
  } finally {
    await browser.close()
  }
})

test('Babylon readback expands odd-width single-channel textures to opaque top-down grayscale', async () => {
  await ensureBundle(false)
  const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS })
  try {
    const page = await browser.newPage()
    await page.goto(pathToFileURL(INDEX_HTML).href)
    await page.waitForFunction(() => window.nmReady === true, { timeout: 30000 })
    const results = await page.evaluate(() => window.nmRunSingleChannelReadback())
    const expected = [191, 191, 191, 64, 64, 64].flatMap(value => [value, value, value, 255])
    assert.deepEqual(results, ['r8', 'r16f', 'r32f'].map(format => ({ format, pixels: expected, error: 0, packAlignment: 4 })))
  } finally {
    await browser.close()
  }
})

test('the browser compiler keeps the effect program grammar', async () => {
  await ensureBundle(false)
  const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS })
  try {
    const page = await browser.newPage()
    await page.goto(pathToFileURL(INDEX_HTML).href)
    await page.waitForFunction(() => window.nmReady === true, { timeout: 30000 })
    const compile = source => page.evaluate(dsl => window.nmCompileEffectGraph(dsl).renderSurface, source)
    assert.equal(await compile('search synth\nread(o0).write(o1)\nrender(o1)'), 'o1')
    await assert.rejects(compile('search synth\nread(o0, tex: o1).write(o2)\nrender(o2)'), /Cannot mix positional and keyword arguments/)
    await assert.rejects(compile('search synth\nlet x = {value: 1}\nread(o0).write(o1)\nrender(o1)'), /Expected expression after '='/)
    await assert.rejects(compile('search synth\nscene(camera()).write(o0)\nrender(o0)'), /Babylon.js requires an effect graph/)
  } finally {
    await browser.close()
  }
})

test('NoisemakerRenderer replaces lost GPU state and resumes rendering after context restoration', async () => {
  await ensureBundle(false)
  const fat = await exportFatGraph(readFileSync(join(ROOT, 'parity/programs/noise.dsl'), 'utf8'))
  const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS })

  try {
    const page = await browser.newPage()
    await page.goto(pathToFileURL(INDEX_HTML).href)
    await page.waitForFunction(() => window.nmReady === true, { timeout: 30000 })
    const result = await page.evaluate(
      async ({ fat }) => window.nmRunRendererContextRestore(fat, { size: 16, time: 0.25 }),
      { fat }
    )

    assert.equal(result.pipelineReplaced, true)
    assert.equal(result.sinkCloseOptions.backendLost, true)
    assert.deepEqual(result.before, result.after)
    assert.equal(result.contextLostObserversRemoved, 1)
    assert.equal(result.contextRestoredObserversRemoved, 1)
  } finally {
    await browser.close()
  }
})

test('Babylon frame export applies alpha modes to odd-width RGBA8 pixels in real WebGL2', async () => {
  await ensureBundle(false)
  const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS })

  try {
    const page = await browser.newPage()
    await page.goto(pathToFileURL(INDEX_HTML).href)
    await page.waitForFunction(() => window.nmReady === true, { timeout: 30000 })
    const result = await page.evaluate(async () => window.nmRunFrameExportAlphaModes())

    assert.equal(result.width, 3)
    assert.equal(result.height, 2)
    assert.equal(result.rowStride, 12)
    assert.deepEqual(result.straight, [
      255, 255, 255, 128, 0, 255, 0, 64, 255, 0, 0, 255,
      255, 0, 255, 128, 0, 255, 255, 64, 255, 255, 0, 0
    ])
    assert.deepEqual(result.opaque, [
      255, 255, 255, 255, 0, 255, 0, 255, 255, 0, 0, 255,
      255, 0, 255, 255, 0, 255, 255, 255, 255, 255, 0, 255
    ])
    assert.deepEqual(result.premultiplied, [
      128, 128, 128, 128, 0, 64, 0, 64, 255, 0, 0, 255,
      128, 0, 128, 128, 0, 64, 64, 64, 0, 0, 0, 0
    ])
    const quantize = value => Math.floor(Math.min(1, Math.max(0, value)) * 255 + 0.5)
    const sourcePixels = [
      [255, 255, 255, 128], [0, 255, 0, 64], [255, 0, 0, 255],
      [255, 0, 255, 128], [0, 255, 255, 64], [255, 255, 0, 0]
    ]
    for (const alphaMode of ['straight', 'opaque', 'premultiplied']) {
      const expected = sourcePixels.flatMap(pixel =>
        exportDisplayP3(pixel.map(value => value / 255), { alphaMode }).map(quantize)
      )
      assert.deepEqual(result.displayP3[alphaMode], expected)
    }
  } finally {
    await browser.close()
  }
})

test('Babylon frame export honors a gamut p3 graph through the renderer reconstruction', async () => {
  await ensureBundle(false)
  const base = 'search synth\nnoise(seed: 1, scaleX: 50, scaleY: 50, octaves: 2).write(o0)\nrender(o0)'
  const p3 = 'search synth\ngamut p3\nnoise(seed: 1, scaleX: 50, scaleY: 50, octaves: 2).write(o0)\nrender(o0)'
  const srgbFat = await exportFatGraph(base)
  const p3Fat = await exportFatGraph(p3)
  const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS })

  try {
    const page = await browser.newPage()
    await page.goto(pathToFileURL(INDEX_HTML).href)
    await page.waitForFunction(() => window.nmReady === true, { timeout: 30000 })
    const result = await page.evaluate(
      async ({ p3, srgb }) => window.nmRunFrameExportGamut({ p3, srgb }),
      { p3: p3Fat, srgb: srgbFat }
    )

    assert.equal(result.p3.gamut, 'p3')
    assert.equal(result.srgb.gamut, null)
    const quantize = value => Math.floor(Math.min(1, Math.max(0, value)) * 255 + 0.5)
    const source = [1.2, 0, 0, 1]
    assert.deepEqual(
      result.p3.pixels,
      exportDisplayP3(source, { clampToSrgb: false, alphaMode: 'straight' }).map(quantize)
    )
    assert.deepEqual(
      result.srgb.pixels,
      exportDisplayP3(source, { clampToSrgb: true, alphaMode: 'straight' }).map(quantize)
    )
  } finally {
    await browser.close()
  }
})

test('BabylonBackend uploads borrowed VideoFrame and caller can close immediately', async () => {
  await ensureBundle(false)
  const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS })

  try {
    const page = await browser.newPage()
    await page.goto(pathToFileURL(INDEX_HTML).href)
    await page.waitForFunction(() => window.nmReady === true, { timeout: 30000 })
    const result = await page.evaluate(async () => window.nmRunVideoFrameUpload())

    assert.equal(result.uploadedWidth, 4)
    assert.equal(result.uploadedHeight, 2)
    assert.equal(result.hasTexture, true)
    assert.equal(result.recWidth, 4)
    assert.equal(result.recHeight, 2)
    assert.equal(result.readbackLength, 4 * 2 * 4)
    assert.ok(result.firstPixelR > 200, `Expected red channel > 200, got ${result.firstPixelR}`)
    assert.ok(result.firstPixelG < 50, `Expected green channel < 50, got ${result.firstPixelG}`)
    assert.equal(result.rejectedWidth, 0)
    assert.equal(result.rejectedHeight, 0)
    assert.equal(result.rotWidth, 2)
    assert.equal(result.rotHeight, 4)
  } finally {
    await browser.close()
  }
})

test('NoisemakerRenderer and parity harness apply static and bound program cameras in WebGL2', async () => {
  await ensureBundle(false)
  // Time-invariant 3D geometry filling [-1, 1]^3 so camera viewpoint changes
  // visibly move rendered pixels on both hardware Metal and SwiftShader GL,
  // and frameA -> frameB differences come purely from the bound camera.
  const sceneBody = 'heightmap3d(heightTex: solid(color: #ffffff), colorTex: testPattern(pattern: uvMap), volumeSize: x16, heightScale: 1).renderLandscape3d(viewMode: perspective, rotation: vec3(90, 0, 0), bgAlpha: 0, ambient: 1, diffuseIntensity: 0, specularIntensity: 0).write(o0)'
  const defaultFat = await exportFatGraph(`search synth, synth3d, render
${sceneBody}
render(o0)`)
  const staticFat = await exportFatGraph(`search synth, synth3d, render
camera(pos: [0, 0, 2], fov: 30)
${sceneBody}
render(o0)`)
  const boundFat = await exportFatGraph(`search synth, synth3d, render
camera(pos: [osc(), 0, 5], fov: 60)
${sceneBody}
render(o0)`)

  const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS })
  try {
    const page = await browser.newPage()
    await page.goto(pathToFileURL(INDEX_HTML).href)
    await page.waitForFunction(() => window.nmReady === true, { timeout: 30000 })

    // 1. Static camera(pos: [0, 0, 2], fov: 30): applied on load, renders distinct viewpoint from default,
    //    and matches the reference WebGL2Backend byte-for-byte.
    const defaultRun = await page.evaluate(
      async ({ fat }) => window.nmRunViaRenderer(fat, { size: 32, time: 0.25, frames: 2 }),
      { fat: defaultFat }
    )
    const staticRun = await page.evaluate(
      async ({ fat }) => window.nmRunViaRenderer(fat, { size: 32, time: 0.25, frames: 2 }),
      { fat: staticFat }
    )
    const staticRef = await page.evaluate(
      async ({ fat }) => window.nmRunFatGraphWebGL2(fat, { size: 32, time: 0.25, frames: 2 }),
      { fat: staticFat }
    )
    assert.deepEqual(staticRun.afterLoadCamera.pos, [0, 0, 2])
    assert.equal(staticRun.afterLoadCamera.fov, 30)
    assert.deepEqual(staticRun.camera.pos, [0, 0, 2])
    assert.equal(staticRun.camera.fov, 30)
    assert.notDeepEqual(staticRun.data, defaultRun.data)
    assert.deepEqual(staticRun.data, staticRef.data)

    // 2. Bound camera(pos: [osc(), 0, 5], fov: 60): evaluates per frame without throwing TypeError,
    //    updates viewpoint between t=0.24 and t=0.26, and matches the parity harness & reference backend.
    const boundFrames = await page.evaluate(
      async ({ fat }) => window.nmRunRendererFrames(fat, { size: 32, times: [0.24, 0.26] }),
      { fat: boundFat }
    )
    const [frameA, frameB] = boundFrames.frames
    assert.equal(frameA.camera.fov, 60)
    assert.equal(frameB.camera.fov, 60)
    assert.ok(frameA.camera.pos[0] < -1, `expected negative camera.pos[0] at t=0.24, got ${frameA.camera.pos[0]}`)
    assert.ok(frameB.camera.pos[0] > 1, `expected positive camera.pos[0] at t=0.26, got ${frameB.camera.pos[0]}`)
    assert.notDeepEqual(frameA.data, frameB.data)

    const harnessBound = await page.evaluate(
      async ({ fat }) => window.nmRunFatGraph(fat, { size: 32, time: 0.24, frames: 2, timestep: 0.02 }),
      { fat: boundFat }
    )
    const refBound = await page.evaluate(
      async ({ fat }) => window.nmRunFatGraphWebGL2(fat, { size: 32, time: 0.24, frames: 2, timestep: 0.02 }),
      { fat: boundFat }
    )
    assert.deepEqual(harnessBound.data, refBound.data)
    assert.deepEqual(frameB.data, refBound.data)
  } finally {
    await browser.close()
  }
})
