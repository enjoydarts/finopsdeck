import { ProviderError } from './types.ts'
import { object } from './validation.ts'

export interface DecimalField {
  readonly id: string
  /** Static, own-property names starting at the current row. */
  readonly path: readonly string[]
}

export function readDecimalFields(row: Record<string, unknown>, fields: readonly DecimalField[]): ReadonlyArray<readonly [string,unknown]> {
  return fields.map(({id,path}) => {
    let value: unknown = row
    if (!path.length || path.length > 8) throw new ProviderError('invalid_manifest')
    for (const part of path) {
      if (!/^[a-z][a-z0-9_]*$/.test(part) || ['prototype','constructor','__proto__'].includes(part)) throw new ProviderError('invalid_manifest')
      const node = object(value)
      if (!Object.hasOwn(node,part)) throw new ProviderError('invalid_response')
      value = node[part]
    }
    return [id,value] as const
  })
}
