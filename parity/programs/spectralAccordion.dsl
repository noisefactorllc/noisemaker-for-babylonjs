search vj, synth

noise(scaleX: 93, scaleY: 93, octaves: 2, type: sine, ridges: true, speed: 0, seed: 19, colorMode: oklab, hueRotation: 49)
    .spectralAccordion(
    bass: audio(band: audioBand.low, min: 0, max: 1),
    mid: audio(band: audioBand.mid, min: 0, max: 1),
    treble: audio(band: audioBand.high, min: 0, max: 1)
).write(o0)
render(o0)
