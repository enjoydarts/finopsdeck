import {instant} from '../../plugin-sdk/src/index.ts'

// Preserve Neon term precision beyond milliseconds when canonicalizing UTC offsets.
export function neonExactInstant(value:unknown) {
  const normalized = instant(value)
  const fraction = (value as string).match(/\.(\d+)/)?.[1] ?? ''
  return normalized.slice(0,-1) + fraction.slice(3).replace(/0+$/,'') + 'Z'
}
