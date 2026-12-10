search synth, points, render

perlin(scale: 35, colorMode: rgb)
  .write(o1)

perlin(scale: 22, octaves: 4, colorMode: mono)
  .write(o2)

solid()
  .pointsEmit(stateSize: x256)
  .heightGrid(heightTex: read(o2), diffuseTex: read(o1))
  .pointsBillboardRender(viewMode: perspective, pointSize: 2, density: 100)
  .write(o0)

render(o0)
