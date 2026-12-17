search vj, synth

noise(scaleX: 92, scaleY: 77, octaves: 3, type: hermite, speed: 0, seed: 28, colorMode: oklab, hueRotation: 248)
    .parallaxInk(
    bass: audio(band: audioBand.low, min: 0, max: 1),
    mid: audio(band: audioBand.mid, min: 0, max: 1),
    treble: audio(band: audioBand.high, min: 0, max: 1)
).write(o0)
render(o0)
