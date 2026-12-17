search vj, synth

noise(scaleX: 91, scaleY: 91, octaves: 4, speed: 0, seed: 34, colorMode: hsv, hueRotation: 174, hueRange: 18)
    .rollerGhost(
    bass: audio(band: audioBand.low, min: 0, max: 1),
    mid: audio(band: audioBand.mid, min: 0, max: 1),
    treble: audio(band: audioBand.high, min: 0, max: 1)
).write(o0)
render(o0)
