/**
 * Portable v2 admission checks, registration arg metadata forwarding, and
 * starter classification shared by the Babylon.js engine loader.
 */

export const PORTABLE_FORMAT = 'noisemaker-portable-effect'
export const PORTABLE_VERSION = 2

export const PIPELINE_INPUTS = [
  'inputTex', 'inputTex3d', 'inputGeo',
  'inputXyz', 'inputVel', 'inputRgba',
  'selfTex', 'feedback', 'src',
  'o0', 'o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7',
]

function isRecord (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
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
  if (definition.format === undefined && definition.version !== undefined && definition.version !== PORTABLE_VERSION) {
    throw new TypeError(`Portable effect: unsupported format version "${definition.version}"; supported version is ${PORTABLE_VERSION}`)
  }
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
  return !((instance.passes || []).some((p) =>
    p.inputs && Object.values(p.inputs).some((v) => PIPELINE_INPUTS.includes(v))))
}
