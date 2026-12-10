search synth, points, render
migration 9
camera(pos: [0, 0, 2], target: [0, 0, 0], up: [0, 1, 0], fov: 60, height: 2)
testPattern(pattern: gradient).write(o1)
testPattern(pattern: colorBars).write(o2)
solid().pointsEmit(stateSize: x64).heightGrid(heightTex: read(o1), diffuseTex: read(o2), gridScale: 80, heightScale: 25).pointsBillboardRender(blendMode: alpha, depositOpacity: 100, viewMode: ortho, shapeMode: star, rotation: vec3(31.512679, 0, 0), translation: vec3(0, -0.3, 0.25), zoom: 0.8, focalDistance: 2, sizeDistance: 4, brightnessDistance: 5, pointSize: 2, density: 100, intensity: 0, inputIntensity: 0, aperture: 0.5).write(o0)
render(o0)
