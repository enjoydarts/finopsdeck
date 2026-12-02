import { isOciTenancyOcid } from '../../plugin-sdk/src/oci-usage.ts'
import { currency, decimal, instant } from '../../plugin-sdk/src/validation.ts'

export interface OciCostReportLine {
  reference: string
  backReference: string | null
  tenancy: string
  subscription: string | null
  start: string
  end: string
  service: string | null
  region: string | null
  compartment: string | null
  resource: string | null
  sku: string | null
  unit: string | null
  overage: string | null
  currency: string
  amount: string
  quantity: string | null
  unitPrice: string | null
  correction: boolean
}

type ErrorCode = 'schema' | 'row' | 'limit'
export class OciCostReportError extends Error {
  readonly code: ErrorCode
  readonly row?: number
  constructor(code: ErrorCode, row?: number) {
    super('OCI cost report ' + code)
    this.code = code
    this.row = row
  }
}

const columns = {
  reference:'lineItem/referenceNo', backReference:'lineItem/backReferenceNo', tenancy:'lineItem/TenantId',
  start:'lineItem/intervalUsageStart', end:'lineItem/intervalUsageEnd', correction:'lineItem/isCorrection',
  service:'product/service', region:'product/region', compartment:'product/compartmentId',
  resource:'product/resourceId', subscription:'cost/subscriptionId',
  sku:'cost/productSku', unit:'cost/billingUnitReadable', overage:'cost/overageFlag', currency:'cost/currencyCode',
  amount:'cost/myCost', quantity:'usage/billedQuantity', unitPrice:'cost/unitPrice'
} as const
type Field = keyof typeof columns
const required: Field[] = ['reference','backReference','tenancy','subscription','start','end','currency','amount','correction']

// Keep at most one decoded CSV record until the consumer validates and projects it.
function* records(text: string) {
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0
  let row = 1
  while (pos < text.length) {
    const cells: string[] = []
    const invalid = () => new OciCostReportError(row === 1 ? 'schema' : 'row',row)
    while (true) {
      if (cells.length === 2048) throw new OciCostReportError('limit',row)
      if (text[pos] === '"') {
        const start = ++pos
        while (true) {
          const close = text.indexOf('"',pos)
          if (close === -1) throw invalid()
          pos = close + 1
          if (text[pos] !== '"') {
            cells.push(text.slice(start,close).replaceAll('""','"'))
            break
          }
          pos++
        }
      } else {
        const start = pos
        while (pos < text.length && text[pos] !== ',' && text[pos] !== '\n' && text[pos] !== '\r') {
          if (text[pos] === '"') throw invalid()
          pos++
        }
        cells.push(text.slice(start,pos))
      }
      if (text[pos] === ',') {
        pos++
        continue
      }
      if (text[pos] === '\r') {
        if (text[++pos] !== '\n') throw invalid()
      }
      if (text[pos] === '\n') pos++
      else if (pos !== text.length) throw invalid()
      break
    }
    yield cells
    row++
  }
}

function headers(cells: string[]) {
  const index = new Map<Field,number>()
  const native = new Map<string,Field>()
  for (const field of Object.keys(columns) as Field[]) native.set(columns[field].toLowerCase(),field)
  cells.forEach((cell,i) => {
    // Oracle reports have used different capitalizations of the same ASCII column names.
    if (!/^[A-Za-z/]+$/.test(cell)) return
    const field = native.get(cell.toLowerCase())
    if (!field) return
    if (index.has(field)) throw new OciCostReportError('schema',1)
    index.set(field,i)
  })
  if (required.some(field => !index.has(field))) throw new OciCostReportError('schema',1)
  return index
}

function decode(cells: string[], index: Map<Field,number>, row: number): OciCostReportLine {
  const invalid = () => new OciCostReportError('row',row)
  function value(field: Field) {
    const position = index.get(field)
    const cell = position === undefined ? '' : cells[position]!
    if (cell !== cell.trim() || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(cell)) throw invalid()
    return cell
  }
  function exact(field: 'amount' | 'quantity' | 'unitPrice') {
    const raw = value(field)
    if (!raw || raw.length > 80) throw invalid()
    const normalized = decimal(raw)
    if (normalized.length > 80) throw invalid()
    return normalized
  }
  function timestamp(field: 'start' | 'end') {
    const raw = value(field)
    if (/^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/.test(raw)) return instant(raw.slice(0,-1) + ':00Z',true)
    // Keep every nonzero fractional digit when projecting to UTC milliseconds.
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3}0{0,6})?Z$/.test(raw)) throw invalid()
    return instant(raw,true)
  }
  try {
    const reference = value('reference')
    const backReference = value('backReference') || null
    const tenancy = value('tenancy')
    const correction = value('correction').toLowerCase()
    const start = timestamp('start')
    const end = timestamp('end')
    const denomination = value('currency')
    if (!/^[A-Za-z]{3}$/.test(denomination)) throw invalid()
    if (!reference || !isOciTenancyOcid(tenancy) || start >= end ||
        !['true','false'].includes(correction) || (correction === 'true') !== Boolean(backReference) ||
        backReference === reference) throw invalid()
    return {
      reference, backReference, tenancy, start, end, correction:correction === 'true',
      subscription:value('subscription') || null, service:value('service') || null, region:value('region') || null,
      compartment:value('compartment') || null,
      resource:value('resource') || null, sku:value('sku') || null, unit:value('unit') || null, overage:value('overage') || null,
      currency:currency(denomination), amount:exact('amount'), quantity:value('quantity') ? exact('quantity') : null,
      unitPrice:value('unitPrice') ? exact('unitPrice') : null
    }
  } catch {
    throw invalid()
  }
}

export function parseOciCostReport(text: string, maxRows: number): OciCostReportLine[] {
  if (!Number.isSafeInteger(maxRows) || maxRows < 0) throw new OciCostReportError('limit')
  const reader = records(text)
  const first = reader.next()
  if (first.done) throw new OciCostReportError('schema',1)
  const index = headers(first.value)
  const width = first.value.length
  const lines: OciCostReportLine[] = []
  for (const cells of reader) {
    const row = lines.length + 2
    if (lines.length === maxRows) throw new OciCostReportError('limit',row)
    if (cells.length !== width) throw new OciCostReportError('row',row)
    lines.push(decode(cells,index,row))
  }
  if (!lines.length) throw new OciCostReportError('schema',1)
  return lines
}
