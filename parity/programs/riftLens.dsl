search vj, synth

noise(scaleX: 97, scaleY: 83, octaves: 4, ridges: true, speed: 0, seed: 22, colorMode: hsv, hueRotation: 146, hueRange: 18)
    .riftLens(
    bass: audio(band: audioBand.low, min: 0, max: 1),
    mid: audio(band: audioBand.mid, min: 0, max: 1),
    treble: audio(band: audioBand.high, min: 0, max: 1)
).write(o0)
render(o0)
