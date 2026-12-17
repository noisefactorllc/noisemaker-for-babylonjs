search vj, synth

noise(scaleX: 94, scaleY: 95, octaves: 4, ridges: true, speed: 0, seed: 43, colorMode: oklab, hueRotation: 113)
    .endlessPrint(
    bass: audio(band: audioBand.low, min: 0, max: 1),
    mid: audio(band: audioBand.mid, min: 0, max: 1),
    treble: audio(band: audioBand.high, min: 0, max: 1)
).write(o0)
render(o0)
