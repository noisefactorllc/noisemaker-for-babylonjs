/**
 * Exact binary32 discrete integer coercion and binder-level rounding for
 * BabylonBackend uniform uploads and std140 UBO packing.
 */

export const DISCRETE_INT_LIMIT = 16777216 // 2^24 exact binary32 integer bound

export function coerceDiscreteInt (value, { truncate = false, unsigned = false, name = '' } = {}) {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`Integer uniform${name ? ` "${name}"` : ''} must be a finite number`)
  }
  if (Math.abs(value) >= DISCRETE_INT_LIMIT) {
    throw new RangeError(`Integer uniform${name ? ` "${name}"` : ''} must satisfy |value| < 2^24`)
  }
  const rounded = truncate ? (value | 0) : Math.round(value)
  if (Math.abs(rounded) >= DISCRETE_INT_LIMIT) {
    throw new RangeError(`Integer uniform${name ? ` "${name}"` : ''} rounds outside |value| < 2^24`)
  }
  const canonical = rounded === 0 ? 0 : rounded
  if (unsigned) {
    if (canonical < 0) {
      throw new RangeError(`Unsigned integer uniform${name ? ` "${name}"` : ''} must be non-negative`)
    }
    return canonical >>> 0
  }
  return canonical
}

/**
 * Binder-level integer uniform rounding mirroring WebGL2Backend._setUniform:
 * never throws at draw time (refusal of non-finite / |x| >= 2^24 belongs to
 * the validator), uses WebIDL ToInt32 truncation only under legacy 1.x shaders,
 * otherwise rounds with JS Math.round and canonicalizes -0 to +0.
 */
export function roundDiscreteIntForUpload (value, { truncate = false, unsigned = false } = {}) {
  if (typeof value === 'boolean') return value ? 1 : 0
  const raw = truncate ? (value | 0) : Math.round(value)
  const canonical = raw === 0 ? 0 : raw
  return unsigned ? (canonical >>> 0) : canonical
}

export function canonicalizeFloat (value) {
  if (typeof value === 'number') return Object.is(value, -0) ? 0 : value
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (typeof value[i] === 'number' && Object.is(value[i], -0)) {
        return value.map((item) => (typeof item === 'number' && Object.is(item, -0) ? 0 : item))
      }
    }
  }
  return value
}
