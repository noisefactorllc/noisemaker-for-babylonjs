search synth, points, render
migration 9
camera(pos: [0, 0, 2], target: [0, 0, 0], up: [0, 1, 0], fov: 75, height: 2)
testPattern(pattern: gradient).write(o1)
testPattern(pattern: colorBars).write(o2)
solid().pointsEmit(stateSize: x64).heightGrid(heightTex: read(o1), diffuseTex: read(o2), gridScale: 64, heightScale: 18).pointsRender(viewMode: perspective, rotation: vec3(31.512679, 0, 0), translation: vec3(0, -0.25, 0.3), zoom: 0.8, density: 100, intensity: 0, inputIntensity: 0, matteOpacity: 0).write(o0)
render(o0)
