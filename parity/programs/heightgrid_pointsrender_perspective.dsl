search synth, points, render

perlin(scale: 35, colorMode: rgb)
  .write(o1)

perlin(scale: 22, octaves: 4, colorMode: mono)
  .write(o2)

solid()
  .pointsEmit(stateSize: x256)
  .heightGrid(heightTex: read(o2), diffuseTex: read(o1), heightScale: 25)
  .pointsRender(viewMode: perspective, rotation: vec3(31.513, 0, 0), translation: vec3(0, -12, 22))
  .write(o0)

render(o0)
