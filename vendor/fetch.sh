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
VERSION="${VERSION:-2.0.0-pre.27}"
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
codes=$(node -e 'const m=require(process.argv[1]); console.log(Object.keys(m).join("\n"))' "$EFFECTS/manifest.json")
n=0; ok=0; miss=0
for id in $codes; do
  n=$((n+1))
  ns="${id%%/*}"; eff="${id##*/}"
  mkdir -p "$EFFECTS/$ns"
  if curl -fsSL --max-time 30 "$BASE/effects/$ns/$eff.js" -o "$EFFECTS/$ns/$eff.js"; then ok=$((ok+1)); else echo "[vendor]   MISS $id"; miss=$((miss+1)); fi
done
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
const grammarPins = { '1.5.0': '6596d11a2b54de9c80bbc21826d4797d3499d79715e5fafb1edb4597f73e20e7', '2.0.0-pre.22': '96cedd96d81ebba78dfe2bd441eaa8cfe3f4d8e5b0ea83a9f056ad24e797000b', '2.0.0-pre.23': 'be122053db19b847d97aa296e0a8af0c0203db478973f463e2fe20211a0c7dc1', '2.0.0-pre.27': 'c5f4e2f04633ca00445f433f61754f174910ee7cf23607bbccd4e5d8b0c46c20' }
if (!/^1\.0\.\d+$/.test(version)) {
  if (grammarPins[version] !== upstreamHash) {
    throw new Error('Verify the stable DSL grammar against the fetched Noisemaker core before using this version.')
  }
  // Retain the stable 1.x grammar, including mixed arguments for MIDI and audio.
  source = source
    .replace('const allowMixed = true;', 'const allowMixed = nameToken.lexeme === "midi" || nameToken.lexeme === "audio";')
    .replace('    "LBRACKET",\n    "LBRACE",\n    "TRUE",', '    "LBRACKET",\n    "TRUE",')
    .replace(/^      case "LBRACE": \{[\s\S]*?^      }\n(?=      default:)/m, '')
    .replace('const sceneIR = compileScene(compilationResult);', `if (compilationResult.plans?.some(plan => plan.chain?.some(step => step.op === "_scene.scene"))) {
    throw new Error("Babylon.js requires an effect graph.");
  }
  const sceneIR = null;`)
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
echo "[vendor] done: core + manifest + $ok/$n mini-bundles (version $VERSION, build ${core_build:-unknown})"
