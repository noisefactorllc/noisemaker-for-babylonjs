search vj, synth

noise(scaleX: 96, scaleY: 91, octaves: 3, type: catmullRom3x3, speed: 0, seed: 16, colorMode: hsv, hueRotation: 168, hueRange: 18)
    .prismSwarm(
    bass: audio(band: audioBand.low, min: 0, max: 1),
    mid: audio(band: audioBand.mid, min: 0, max: 1),
    treble: audio(band: audioBand.high, min: 0, max: 1)
).write(o0)
render(o0)
