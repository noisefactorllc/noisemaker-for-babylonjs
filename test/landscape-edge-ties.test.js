import { ensurePlaywrightBrowsersPath } from './browser-launch.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright'
import { exportFatGraph } from '../tools/export-fat-graph.mjs'
import { ensureBundle, INDEX_HTML } from '../parity/render-candidate.mjs'

// Port of upstream's voxel edge-tie behavior test (7f3721e9, extended by 3d798150): a voxel
// ray that passes through the edge shared by two cell boundaries crosses both at one
// distance and enters the cell beyond the edge. Whether the two crossings compare equal
// depends on how a shader compiler rounds the ray, so a pixel on such an edge must show
// what the pixels beside it show wherever the surface is one continuous wall, and the
// pinned isometric ray setup must give every backend one identical full frame across the
// edge-grazing panY offsets, the portrait width-fit framing and the tiled portrait render.
// The port has no WebGPU backend, so the rule runs on both of its WebGL2 paths: the
// BabylonBackend candidate and the vendored engine's WebGL2Backend reference.

const WHITE = '255,255,255,255'

// A white cliff, lit only from the side it faces, so its face is white and every other
// face is black. `fill` is the part of the 16 x 16 height image that is full height:
// [x, y, width, height].
const cliffProgram = view => `search synth, synth3d, render
heightmap3d(heightTex: read(o1), tex: solid(color: #ffffff), volumeSize: x16, heightScale: 1, baseHeight: 0).renderLandscape3d(${view}, ambient: 0, diffuseIntensity: 1, specularIntensity: 0, bgAlpha: 0).write(o0)
render(o0)`

// Orthographic view of a cliff that faces +z. The frame is an odd number of pixels wide,
// so the rays of its center column cross x and z boundaries at one distance all the way.
const centerCliff = { width: 129, fill: [0, 8, 16, 8], dsl: cliffProgram('lightDirection: vec3(0, 0, 1)') }
// Perspective view, from the volume's axis, of a cliff that faces -x. Every ray of the
// screen diagonal crosses x and y boundaries at one distance.
const diagonalCliff = { width: 128, fill: [12, 0, 4, 16], dsl: cliffProgram('viewMode: perspective, rotateX: 0, lightDirection: vec3(-1, 0, 0)') }

// The default heightmap3d program at volume size x128 on a 257 by 129 frame, as
// a port's parity run renders it (upstream 3d798150). The pinned isometric setup
// must give both WebGL2 paths the same frame across these vertical pan offsets,
// whose rays graze voxel edges on this frame.
const panSweep = [
  -0.18000094592571259,
  -0.18000093102455139,
  -0.1800009161233902,
  -0.180000901222229,
  -0.18000002205371857,
  -0.18000000715255737,
  -0.17999999225139618,
  -0.17999997735023499,
  -0.1799999624490738,
  -0.1799999475479126
]
const measuredProgram = `search synth, synth3d, render

noise(scaleX: 90, scaleY: 90, colorMode: mono, speed: 0).write(o1)
gradient(type: fourCorners, color1: #006e94, color2: #24e4ff, color3: #bcff46, color4: #efffff).write(o2)
heightmap3d(heightTex: read(o1), tex: read(o2), volumeSize: x128).renderLandscape3d(panY: -0.18).write(o0)
render(o0)`
// Portrait framing of the same program exercises the width-fit branch of the
// isometric span calculation on both WebGL2 paths.
const portraitMeasured = { size: [129, 257], dsl: measuredProgram }
// Portrait tiled rendering at non-unit zoom exercises nonzero tileOffset,
// fullResolution, width-fit division, and zoom scaling on both paths.
const portraitTiled = { full: [64, 96], tile: [32, 48], dsl: `search synth3d, render
shape3d(volumeSize: x32).renderLandscape3d(zoom: 1.25, panY: -0.18).write(o0)
render(o0)` }

function pixel (frame, width, x, y) {
  const at = (y * width + x) * 4
  return `${frame[at]},${frame[at + 1]},${frame[at + 2]},${frame[at + 3]}`
}

test('a voxel ray through an edge shows the face the neighboring voxels leave exposed', { timeout: 300000 }, async () => {
  await ensurePlaywrightBrowsersPath()
  await ensureBundle(false)
  const browser = await chromium.launch({ headless: true,
    args: ['--disable-gpu-sandbox', '--use-angle=metal'] })
  try {
    const page = await browser.newPage()
    const errs = []
    page.on('console', m => { if (m.type() === 'error') errs.push(m.text()) })
    page.on('pageerror', e => errs.push(String(e)))
    await page.goto(pathToFileURL(INDEX_HTML).href)
    await page.waitForFunction(() => window.nmReady === true)

    const render = (fat, size, fill, reference = false, tileRegion = null) => page.evaluate(async args => {
      const fn = args.reference ? window.nmRunFatGraphWebGL2 : window.nmRunFatGraph
      const result = await fn(args.fat, {
        size: args.size, frames: 2, time: 0.25,
        external: args.fill ? { height: { size: 16, fill: args.fill } } : undefined,
        tileRegion: args.tileRegion
      })
      return { data: result.data, width: result.width, height: result.height }
    }, { fat, size, fill, reference, tileRegion }).catch(e => { throw new Error(e.message + (errs.length ? '\nconsole:\n' + errs.join('\n') : '')) })

    // Full-frame byte equality between the port's two WebGL2 paths (upstream 3d798150
    // asserts the same between WebGL2 and WebGPU; this port has no WebGPU backend).
    const diffPixels = (a, b) => {
      assert.equal(a.width, b.width)
      assert.equal(a.height, b.height)
      const diffs = []
      for (let i = 0; i < a.data.length; i += 4) {
        if (a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] ||
            a.data[i + 2] !== b.data[i + 2] || a.data[i + 3] !== b.data[i + 3]) {
          diffs.push(`(${(i / 4) % a.width},${Math.floor((i / 4) / a.width)})` +
            ` candidate=${a.data[i]},${a.data[i + 1]},${a.data[i + 2]},${a.data[i + 3]}` +
            ` reference=${b.data[i]},${b.data[i + 1]},${b.data[i + 2]},${b.data[i + 3]}`)
        }
      }
      return diffs
    }

    for (const [label, reference] of [['BabylonBackend', false], ['WebGL2Backend reference', true]]) {
      // Orthographic view, center column. Where the pixels on both sides of the center
      // column look at the cliff face, so does the column.
      const centerFat = await exportFatGraph(centerCliff.dsl)
      const centerFrame = await render(centerFat, centerCliff.width, centerCliff.fill, reference)
      const middle = (centerCliff.width - 1) / 2
      const faceRows = Array.from({ length: centerCliff.width }, (_, y) => y).filter(y =>
        pixel(centerFrame.data, centerCliff.width, middle - 1, y) === WHITE &&
        pixel(centerFrame.data, centerCliff.width, middle + 1, y) === WHITE)
      assert.ok(faceRows.length > 8, `${label}: the center column must cross the lit cliff face (found ${faceRows.length} face rows)`)
      const offFace = faceRows.filter(y => pixel(centerFrame.data, centerCliff.width, middle, y) !== WHITE)
      assert.deepEqual(offFace, [], `${label}: the center column looks at the lit cliff face through voxel edges, and ${offFace.length} of its ${faceRows.length} pixels there show ${offFace.length ? pixel(centerFrame.data, centerCliff.width, middle, offFace[0]) : ''}`)

      // Perspective view, screen diagonal. The diagonal pixels look at the cliff face
      // through its voxel edges; the pixels beside them do not.
      const diagonalFat = await exportFatGraph(diagonalCliff.dsl)
      const diagonalFrame = await render(diagonalFat, diagonalCliff.width, diagonalCliff.fill, reference)
      for (const at of [92, 96, 100]) {
        const beside = [pixel(diagonalFrame.data, diagonalCliff.width, at - 1, at), pixel(diagonalFrame.data, diagonalCliff.width, at + 1, at)]
        assert.deepEqual(beside, [WHITE, WHITE], `${label}: the pixels beside ${at},${at} must look at the lit cliff face (saw ${beside.join(' / ')})`)
        assert.equal(pixel(diagonalFrame.data, diagonalCliff.width, at, at), WHITE, `${label}: pixel ${at},${at} looks at the lit cliff face through a voxel edge`)
      }
    }

    // The measured program, its portrait framing, and every edge-grazing panY offset
    // must give the port's two WebGL2 paths one identical full frame (upstream 3d798150
    // asserts the same between WebGL2 and WebGPU; this port has no WebGPU backend).
    const crossPath = async (fat, size, label) => {
      const frames = [await render(fat, size, null, false), await render(fat, size, null, true)]
      assert.deepEqual(diffPixels(frames[0], frames[1]), [], `${label} renders identically on both WebGL2 paths`)
      return frames
    }
    await crossPath(await exportFatGraph(measuredProgram), [257, 129], 'the measured program')
    for (const panY of panSweep) {
      await crossPath(await exportFatGraph(measuredProgram.replace('panY: -0.18', `panY: ${panY}`)),
        [257, 129], `the measured program at panY ${panY}`)
    }
    await crossPath(await exportFatGraph(portraitMeasured.dsl), portraitMeasured.size, 'the portrait framing')

    // Portrait tiled rendering at non-unit zoom: each path's stitched tiles must equal
    // its own untiled frame, and the untiled frames must match across the paths.
    const tiledFat = await exportFatGraph(portraitTiled.dsl)
    const untiledFrames = await crossPath(tiledFat, portraitTiled.full, 'the zoomed portrait program')
    for (const [label, untiled, reference] of [
      ['BabylonBackend', untiledFrames[0], false], ['WebGL2Backend reference', untiledFrames[1], true]
    ]) {
      const stitched = new Array(portraitTiled.full[0] * portraitTiled.full[1] * 4).fill(0)
      for (const offset of [
        [0, 0], [portraitTiled.tile[0], 0], [0, portraitTiled.tile[1]], [portraitTiled.tile[0], portraitTiled.tile[1]]
      ]) {
        const tile = await render(tiledFat, portraitTiled.tile, null, reference,
          { offset, fullResolution: portraitTiled.full, renderScale: 1 })
        assert.equal(tile.width, portraitTiled.tile[0])
        assert.equal(tile.height, portraitTiled.tile[1])
        for (let row = 0; row < portraitTiled.tile[1]; row++) {
          // The readbacks are top-down; offset [0, 0] renders the image's bottom half.
          const fullRow = portraitTiled.full[1] - offset[1] - portraitTiled.tile[1] + row
          const dst = (fullRow * portraitTiled.full[0] + offset[0]) * 4
          for (let k = 0; k < portraitTiled.tile[0] * 4; k++) {
            stitched[dst + k] = tile.data[row * portraitTiled.tile[0] * 4 + k]
          }
        }
      }
      assert.deepEqual(
        diffPixels({ width: portraitTiled.full[0], height: portraitTiled.full[1], data: stitched }, untiled),
        [], `${label}: the stitched tiled render equals its untiled frame`)
    }

    assert.deepEqual(errs, [], 'no console or page errors')
    await page.close()
  } finally {
    await browser.close()
  }
})
