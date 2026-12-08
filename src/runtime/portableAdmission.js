/**
 * Portable v2 admission checks, registration arg metadata forwarding, and
 * starter classification shared by the Babylon.js engine loader.
 */

export const PORTABLE_FORMAT = 'noisemaker-portable-effect'
export const PORTABLE_VERSION = 2

const TILING_MODES = new Set(['exact', 'overlap', 'none'])
const LOOP_LEVELS = new Set(['noise', 'exact'])
const RADIUS_PX_KEYS = new Set(['px', 'renderScale'])
const RADIUS_PARAM_KEYS = new Set(['param', 'scale', 'add', 'min', 'max', 'abs', 'renderScale'])
const RADIUS_COMBINE_KEYS = new Set(['max', 'sum', 'prod'])

export const PIPELINE_INPUTS = [
  'inputTex', 'inputTex3d', 'inputGeo',
  'inputXyz', 'inputVel', 'inputRgba',
  'src',
  'o0', 'o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7',
]

function isRecord (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizePassList (passes) {
  if (Array.isArray(passes)) return passes
  if (isRecord(passes)) {
    return Object.entries(passes).map(([name, pass]) => (isRecord(pass) ? { name, ...pass } : pass))
  }
  return []
}

function validateSamplingRadius (spec, globals, basePath = 'samplingRadius', depth = 0) {
  if (depth > 8) throw new TypeError(`Portable effect: ${basePath} exceeds maximum nesting depth`)
  if (typeof spec === 'number') {
    if (!Number.isFinite(spec) || spec < 0) {
      throw new TypeError(`Portable effect: ${basePath} must be a non-negative finite number`)
    }
    return
  }
  if (!isRecord(spec)) {
    throw new TypeError(`Portable effect: ${basePath} must be a non-negative number or a radius expression object`)
  }
  const keys = Object.keys(spec)
  if (keys.length === 0) throw new TypeError(`Portable effect: ${basePath} must not be empty`)
  const hasPx = Object.hasOwn(spec, 'px')
  const hasParam = Object.hasOwn(spec, 'param')
  const combineKey = (!hasPx && !hasParam) ? keys.find((k) => RADIUS_COMBINE_KEYS.has(k)) : undefined
  const formCount = (hasPx ? 1 : 0) + (hasParam ? 1 : 0) + (combineKey ? 1 : 0)
  if (formCount !== 1) {
    throw new TypeError(`Portable effect: ${basePath} must specify exactly one of px, param, max, sum, or prod`)
  }
  if (hasPx) {
    for (const k of keys) {
      if (!RADIUS_PX_KEYS.has(k)) throw new TypeError(`Portable effect: ${basePath}.${k} is not a recognized pixel-radius field`)
    }
    if (typeof spec.px !== 'number' || !Number.isFinite(spec.px) || spec.px < 0) {
      throw new TypeError(`Portable effect: ${basePath}.px must be a non-negative finite number`)
    }
    if (spec.renderScale !== undefined && typeof spec.renderScale !== 'boolean') {
      throw new TypeError(`Portable effect: ${basePath}.renderScale must be a boolean`)
    }
    return
  }
  if (hasParam) {
    for (const k of keys) {
      if (!RADIUS_PARAM_KEYS.has(k)) throw new TypeError(`Portable effect: ${basePath}.${k} is not a recognized parameter-radius field`)
    }
    if (typeof spec.param !== 'string' || !spec.param) {
      throw new TypeError(`Portable effect: ${basePath}.param must be a non-empty parameter name`)
    }
    if (isRecord(globals) && !Object.hasOwn(globals, spec.param)) {
      throw new TypeError(`Portable effect: ${basePath}.param names '${spec.param}', which is not declared in globals`)
    }
    for (const numKey of ['scale', 'add', 'min', 'max']) {
      if (spec[numKey] !== undefined && (typeof spec[numKey] !== 'number' || !Number.isFinite(spec[numKey]))) {
        throw new TypeError(`Portable effect: ${basePath}.${numKey} must be a finite number`)
      }
    }
    if (typeof spec.min === 'number' && spec.min < 0) throw new TypeError(`Portable effect: ${basePath}.min must be non-negative`)
    if (typeof spec.max === 'number' && spec.max < 0) throw new TypeError(`Portable effect: ${basePath}.max must be non-negative`)
    if (typeof spec.min === 'number' && typeof spec.max === 'number' && spec.min > spec.max) {
      throw new TypeError(`Portable effect: ${basePath}.min (${spec.min}) must not exceed max (${spec.max})`)
    }
    for (const boolKey of ['abs', 'renderScale']) {
      if (spec[boolKey] !== undefined && typeof spec[boolKey] !== 'boolean') {
        throw new TypeError(`Portable effect: ${basePath}.${boolKey} must be a boolean`)
      }
    }
    return
  }
  for (const k of keys) {
    if (k !== combineKey) throw new TypeError(`Portable effect: ${basePath}.${k} is not allowed alongside '${combineKey}'`)
  }
  const items = spec[combineKey]
  if (!Array.isArray(items) || items.length === 0) {
    throw new TypeError(`Portable effect: ${basePath}.${combineKey} must be a non-empty array of radius expressions`)
  }
  for (let i = 0; i < items.length; i += 1) {
    validateSamplingRadius(items[i], globals, `${basePath}.${combineKey}.${i}`, depth + 1)
  }
}

function validateFallbackTilingAndLoop (definition) {
  const { tiling, tilingReason, samplingRadius, loopLevel, globals } = definition
  if (tiling === undefined) {
    if (tilingReason !== undefined) throw new TypeError('Portable effect: tilingReason requires tiling: "none"')
    if (samplingRadius !== undefined) throw new TypeError('Portable effect: samplingRadius requires a tiling declaration')
  } else {
    if (typeof tiling !== 'string' || !TILING_MODES.has(tiling)) {
      throw new TypeError('Portable effect: tiling must be one of exact, overlap, none')
    }
    if (tiling === 'exact') {
      if (tilingReason !== undefined) throw new TypeError('Portable effect: tilingReason is only allowed when tiling is "none"')
      if (samplingRadius !== undefined && samplingRadius !== 0) {
        throw new TypeError('Portable effect: samplingRadius must be 0 or omitted when tiling is "exact"')
      }
    } else if (tiling === 'overlap') {
      if (tilingReason !== undefined) throw new TypeError('Portable effect: tilingReason is only allowed when tiling is "none"')
      if (samplingRadius === undefined) {
        throw new TypeError('Portable effect: samplingRadius is required when tiling is "overlap"')
      }
      validateSamplingRadius(samplingRadius, globals)
    } else if (tiling === 'none') {
      if (typeof tilingReason !== 'string' || !tilingReason.trim()) {
        throw new TypeError('Portable effect: tilingReason must be a non-empty string when tiling is "none"')
      }
      if (samplingRadius !== undefined) throw new TypeError('Portable effect: samplingRadius must be omitted when tiling is "none"')
    }
  }
  if (loopLevel !== undefined && (typeof loopLevel !== 'string' || !LOOP_LEVELS.has(loopLevel))) {
    throw new TypeError('Portable effect: loopLevel must be one of noise, exact')
  }
}

export function validatePortableDefinition (definition, core = null) {
  if (!isRecord(definition)) {
    throw new TypeError('Portable effect: expected a definition object')
  }
  if (typeof core?.normalizePortableDefinition === 'function') {
    const normalized = core.normalizePortableDefinition(definition, { loadedShaders: true })
    if (normalized?.diagnostics?.length > 0) {
      const error = new Error(`Portable effect: ${normalized.diagnostics.map((d) => d.message).join('; ')}`)
      error.diagnostics = normalized.diagnostics
      throw error
    }
    return normalized.definition
  }
  if (definition.format !== undefined && definition.format !== PORTABLE_FORMAT) {
    throw new TypeError(`Portable effect: unsupported format "${definition.format}"; expected "${PORTABLE_FORMAT}"`)
  }
  if (definition.format === PORTABLE_FORMAT && definition.version !== PORTABLE_VERSION) {
    throw new TypeError(`Portable effect: unsupported format version "${definition.version}"; supported version is ${PORTABLE_VERSION}`)
  }
  validateFallbackTilingAndLoop(definition)
  const passes = Array.isArray(definition.passes)
    ? definition.passes
    : (definition.format === PORTABLE_FORMAT && isRecord(definition.passes)
      ? Object.entries(definition.passes).map(([name, pass]) => (isRecord(pass) ? { name, ...pass } : pass))
      : definition.passes)
  return passes === definition.passes ? definition : { ...definition, passes }
}

export function buildRegistrationArgs ({ ns, func, globals, allChoices, sanitizeEnumName }) {
  return Object.entries(globals || {}).map(([key, spec]) => {
    let enumPath = spec.enum || spec.enumPath
    if (spec.choices && !enumPath) {
      enumPath = `${ns}.${func}.${key}`
      allChoices[ns] = allChoices[ns] || {}
      allChoices[ns][func] = allChoices[ns][func] || {}
      allChoices[ns][func][key] = allChoices[ns][func][key] || {}
      for (const [nm, val] of Object.entries(spec.choices)) {
        if (typeof nm === 'string' && nm.endsWith(':')) continue
        allChoices[ns][func][key][nm] = { type: 'Number', value: val }
        const san = sanitizeEnumName ? sanitizeEnumName(nm) : nm
        if (san && san !== nm) allChoices[ns][func][key][san] = { type: 'Number', value: val }
      }
    }
    const arg = {
      name: key,
      type: spec.type === 'vec4' ? 'color' : spec.type,
      default: spec.default,
      enum: enumPath,
      enumPath,
      min: spec.min,
      max: spec.max,
      uniform: spec.uniform,
      choices: spec.choices,
    }
    if (spec.inheritsSeed !== undefined) arg.inheritsSeed = spec.inheritsSeed
    if (spec.unset !== undefined) arg.unset = spec.unset
    if (spec.displayOrder !== undefined) arg.displayOrder = spec.displayOrder
    if (spec.ui !== undefined) arg.ui = spec.ui
    return arg
  })
}

export function isStarterDefinition (instance) {
  if (!instance) return false
  if (typeof instance.starter === 'boolean') return instance.starter
  return !(normalizePassList(instance.passes).some((p) =>
    p?.inputs && Object.values(p.inputs).some((v) => PIPELINE_INPUTS.includes(v))))
}
