search vj, synth

noise(scaleX: 82, scaleY: 97, octaves: 3, speed: 0, seed: 40, colorMode: oklab, hueRotation: 184)
    .timeMosaic(
    bass: audio(band: audioBand.low, min: 0, max: 1),
    mid: audio(band: audioBand.mid, min: 0, max: 1),
    treble: audio(band: audioBand.high, min: 0, max: 1)
).write(o0)
render(o0)
