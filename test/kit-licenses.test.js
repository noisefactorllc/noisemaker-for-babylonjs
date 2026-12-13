import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

// Regression guard: the export kit bundles @babylonjs/core (Apache-2.0), so its
// distribution must carry Babylon's license text and NOTICE file. The kit system only
// ships what kit.config.json's `licenses` list names, so the committed copies under
// export-kit/licenses/ must be byte-identical to the exact dependency distribution
// (node_modules) and each must be referenced by a licenses entry.

const ROOT = fileURLToPath(new URL('..', import.meta.url))

const BABYLON_DIR = join(ROOT, 'node_modules', '@babylonjs', 'core')
// Babylon 9.x ships its license as `license.md` and its attribution notices as
// `NOTICE.md` inside the package; the kit ships both byte-identically.
const REQUIRED = [
  {
    dependency: join(BABYLON_DIR, 'license.md'),
    committed: join(ROOT, 'export-kit', 'licenses', 'babylonjs-core-license.txt'),
    to: 'LICENSES/babylonjs-core-license.txt'
  },
  {
    dependency: join(BABYLON_DIR, 'NOTICE.md'),
    committed: join(ROOT, 'export-kit', 'licenses', 'babylonjs-core-NOTICE.txt'),
    to: 'LICENSES/babylonjs-core-NOTICE.txt'
  }
]

test('kit licenses list ships Babylon license and NOTICE with the bundled engine version', () => {
  const config = JSON.parse(readFileSync(join(ROOT, 'export-kit', 'kit.config.json'), 'utf8'))
  const hostLib = config.hostLib
  assert.ok(hostLib, 'kit.config.json must declare the bundled host library')
  assert.equal(hostLib.package, '@babylonjs/core')

  for (const { committed, to } of REQUIRED) {
    const entry = config.licenses.find(l => l.to === to)
    assert.ok(entry, `kit.config.json licenses must ship ${to}`)
    // The `from` side must be the committed byte-identical copy of the dependency file.
    assert.equal(entry.from, committed.slice(ROOT.length).replaceAll('\\', '/'))
    assert.ok(readFileSync(committed).length > 0, `${entry.from} must be a real file`)
  }
})

test('committed Babylon license files are byte-identical to the installed 9.13.0 distribution', () => {
  const pkg = JSON.parse(readFileSync(join(BABYLON_DIR, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@babylonjs/core')
  assert.equal(pkg.license, 'Apache-2.0')
  assert.ok(
    pkg.version.startsWith('9.13.'),
    `expected the parity-pinned 9.13.x, installed ${pkg.version}`
  )
  assert.equal(pkg.dependencies, undefined, 'Babylon core has no transitive dependencies to attribute')
  for (const { dependency, committed } of REQUIRED) {
    const depBytes = readFileSync(dependency)
    const depHash = createHash('sha256').update(depBytes).digest('hex')
    const committedBytes = readFileSync(committed)
    const committedHash = createHash('sha256').update(committedBytes).digest('hex')
    assert.equal(
      committedHash, depHash,
      `committed ${committed} (${committedHash}) must match the installed package's ${dependency} (${depHash})`
    )
  }
})

function collectJsFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectJsFiles(full))
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) out.push(full)
  }
  return out
}

test('every @babylonjs/core specifier imported by src/ and kit template is reexported and import-mapped', () => {
  const config = JSON.parse(readFileSync(join(ROOT, 'export-kit', 'kit.config.json'), 'utf8'))
  const template = readFileSync(join(ROOT, 'export-kit', 'kit', 'index.template.html'), 'utf8')
  const mapMatch = template.match(/<script type="importmap">([\s\S]*?)<\/script>/)
  assert.ok(mapMatch, 'export-kit/kit/index.template.html must contain an importmap')
  const imports = JSON.parse(mapMatch[1]).imports || {}
  const reexports = new Set(config.hostLib?.reexports || [])

  const specifiers = new Set()
  const importRe = /\bfrom\s+['"](@babylonjs\/core\/[^'"]+)['"]/g
  for (const file of [...collectJsFiles(join(ROOT, 'src')), join(ROOT, 'export-kit', 'kit', 'index.template.html')]) {
    const content = readFileSync(file, 'utf8')
    for (const match of content.matchAll(importRe)) specifiers.add(match[1])
  }
  assert.ok(specifiers.size > 0, 'expected at least one @babylonjs/core deep specifier')
  for (const spec of specifiers) {
    assert.ok(reexports.has(spec), `export-kit/kit.config.json hostLib.reexports missing ${spec}`)
    assert.equal(
      imports[spec], './hostlib/babylon/babylon.esm.js',
      `export-kit/kit/index.template.html importmap missing ${spec}`
    )
  }
})
