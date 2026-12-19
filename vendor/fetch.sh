#!/usr/bin/env bash
# vendor/fetch.sh — vendor the PUBLISHED Noisemaker shader engine from the production CDN.
#
# The port reuses the JS/WebGL2 runtime and restricts its compiler to effect programs.
# We vendor the published distribution
# (https://shaders.noisedeck.app/<VERSION>) so the repo is self-contained — NO sibling
# checkout, no reference to anything in `..`. This is the same artifact noisedeck.app ships:
# a core ESM engine bundle + per-effect "mini-bundles" (production pre-fetches these).
#
# The default VERSION below is the DOCUMENTED engine revision this port is verified against. Bumping it
# is an authority change: re-run `NM_DUAL=1 bash parity/sweep.sh` and `node tools/coverage-map.mjs`,
# and commit the ledger, goldens and coverage map with the new pin.
#
#   bash vendor/fetch.sh             # fetch the pinned, documented revision
#   VERSION=1.0.187 bash vendor/fetch.sh  # deliberate authority bump (requires re-verification)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
VERSION="${VERSION:-1.5.65}"
BASE="https://shaders.noisedeck.app/${VERSION}"
OUT="$HERE/noisemaker"
EFFECTS="$OUT/effects"

mkdir -p "$EFFECTS"
echo "[vendor] engine $BASE -> $OUT"

# 1. Keep the unmodified release core as the source of the port's compiler bundle.
curl -fsSL --max-time 60 "$BASE/noisemaker-shaders-core.esm.js" -o "$OUT/noisemaker-shaders-core.upstream.esm.js"
echo "[vendor]   core: $(wc -c < "$OUT/noisemaker-shaders-core.upstream.esm.js") bytes"

# 2. Manifest (210 effect descriptors).
curl -fsSL --max-time 30 "$BASE/effects/manifest.json" -o "$EFFECTS/manifest.json"

# 3. Per-effect mini-bundles (definition + GLSL/WGSL inline; self-contained ESM, Node-loadable).
#    Downloads run in parallel: a strict sequential fetch of 210 small files can
#    exceed the packed-artifact test's 120 s budget on a rate-limiting network.
codes=$(node -e 'const m=require(process.argv[1]); console.log(Object.keys(m).join("\n"))' "$EFFECTS/manifest.json")
n=$(printf '%s\n' "$codes" | grep -c .)
out_parallel=$(printf '%s\n' "$codes" | xargs -P 8 -n1 sh -c '
  id="$0"
  ns="${id%%/*}"; eff="${id##*/}"
  mkdir -p "'$EFFECTS'/$ns"
  if ! curl -fsSL --max-time 30 "'$BASE'/effects/$ns/$eff.js" -o "'$EFFECTS'/$ns/$eff.js"; then
    echo "[vendor]   MISS $id"
  fi
')
miss=$(printf '%s\n' "$out_parallel" | grep -c 'MISS ' || true)
if [[ $miss -ne 0 ]]; then
  echo "[vendor] FAILED: $miss/$n mini-bundle download(s) missing — refusing to write an integrity record for an incomplete fetch" >&2
  exit 1
fi

# 4. Prepare the same stable compiler for Node and browsers, then record its
#    integrity alongside the original release and mini-bundles.
core_build=$(sed -n 's/^ \* Build: //p' "$OUT/noisemaker-shaders-core.upstream.esm.js" | head -1)
node - "$VERSION" "$OUT" "$core_build" <<'NODE'
const { createHash } = require('node:crypto')
const { readFileSync, writeFileSync, statSync } = require('node:fs')
const { join } = require('node:path')
const [version, out, coreBuild] = process.argv.slice(2)
const sha256 = p => createHash('sha256').update(readFileSync(p)).digest('hex')
const upstreamCore = 'noisemaker-shaders-core.upstream.esm.js'
const portCore = 'noisemaker-shaders-core.esm.js'
const upstreamHash = sha256(join(out, upstreamCore))
let source = readFileSync(join(out, upstreamCore), 'utf8')
if (!/^1\.0\.\d+$/.test(version)) {
  if (version !== '1.5.65' || upstreamHash !== '9a0872ad2eaf07e8d6b854d66d67a063440119d8440da56029fe8e3e5d3b12fa') {
    throw new Error('Verify the stable DSL grammar against the fetched Noisemaker core before using this version.')
  }
  // Retain the stable 1.x grammar, including mixed arguments for MIDI and audio.
  source = source
    .replace('const allowMixed = true;', 'const allowMixed = nameToken.lexeme === "midi" || nameToken.lexeme === "audio";')
    .replace('      if (keywords[lexeme]) {', '      if (Object.hasOwn(keywords, lexeme)) {')
    .replace('    "LBRACKET",\n    "LBRACE",\n    "TRUE",', '    "LBRACKET",\n    "TRUE",')
    .replace(/^      case "LBRACE": \{[\s\S]*?^      }\n(?=      default:)/m, '')
    .replace('const sceneIR = compileScene(compilationResult);', `if (compilationResult.plans?.some(plan => plan.chain?.some(step => step.op === "_scene.scene"))) {
    throw new Error("Babylon.js requires an effect graph.");
  }
  const sceneIR = null;`)
    .replace('function getTagDefinition(tagId) {\n  return TAG_DEFINITIONS[tagId] || null;\n}',
      'function getTagDefinition(tagId) {\n  return typeof tagId === "string" && Object.hasOwn(TAG_DEFINITIONS, tagId) ? TAG_DEFINITIONS[tagId] : null;\n}')
    .replace('function getUniformCategory(spec) {\n  return spec?.ui?.category || DEFAULT_CATEGORY;\n}',
      'function getUniformCategory(spec) {\n  const category = spec?.ui?.category;\n  return typeof category === "string" && category ? category : DEFAULT_CATEGORY;\n}')
  for (const marker of ['Object.hasOwn(TAG_DEFINITIONS, tagId)', 'typeof category === "string" && category']) {
    if (!source.includes(marker)) {
      throw new Error('Verify the tag and category guards against the fetched Noisemaker core before using this version.')
    }
  }
}
writeFileSync(join(out, portCore), source)
const hashes = { [portCore]: sha256(join(out, portCore)), [upstreamCore]: upstreamHash }
// Hash exactly what this fetch delivered (the manifest and its mini-bundles), so a bundle left in
// the folder by an older fetch can never enter the integrity record.
hashes['effects/manifest.json'] = sha256(join(out, 'effects/manifest.json'))
for (const id of Object.keys(JSON.parse(readFileSync(join(out, 'effects/manifest.json'), 'utf8')))) {
  hashes[`effects/${id}.js`] = sha256(join(out, 'effects', `${id}.js`))
}
const sortedHashes = Object.fromEntries(Object.entries(hashes).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
writeFileSync(join(out, 'engine-meta.json'), JSON.stringify({
  version, coreBuild, coreBytes: statSync(join(out, portCore)).size,
  effectCount: Object.keys(sortedHashes).length - 3, manifestBytes: statSync(join(out, 'effects/manifest.json')).size, fetchedFrom: `https://shaders.noisedeck.app/${version}`
}, null, 2) + '\n')
writeFileSync(join(out, 'engine-hashes.json'), JSON.stringify(sortedHashes, null, 2) + '\n')
NODE

echo "$VERSION" > "$OUT/VERSION"
echo "[vendor] done: core + manifest + $((n - miss))/$n mini-bundles (version $VERSION, build ${core_build:-unknown})"
