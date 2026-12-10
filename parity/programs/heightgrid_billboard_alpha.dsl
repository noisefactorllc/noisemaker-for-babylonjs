search synth, points, render

camera(pos: [0, 0, 2], target: [0, 0, 0], up: [0, 1, 0], fov: 60, height: 2)

testPattern(pattern: gradient)
  .write(o1)

testPattern(pattern: colorBars)
  .write(o2)

solid()
  .pointsEmit(stateSize: x256)
  .heightGrid(heightTex: read(o1), diffuseTex: read(o2), gridScale: 80, heightScale: 25)
  .pointsBillboardRender(viewMode: ortho, blendMode: alpha, shapeMode: star, depositOpacity: 100, pointSize: 2, density: 100)
  .write(o0)

render(o0)
