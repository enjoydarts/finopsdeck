import { combineDecimals, currency, decimal, instant, object, previousUtcDay, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, ReadContext } from '../src/collectors.ts'
import { addValue, dimensionId } from '../src/usage-quantities.ts'

const accountPath = '/v2/{organizationId}'
const account = (credentials:Readonly<Record<string,string>>) => 'organization/' + credentials.organizationId
const common = {auth:'bearer',resourceId:account,allowEmpty:true} as const
const maxChargePages = 8

function pageInfo(raw:unknown, per:number) {
  const page = object(raw)
  if (decimal(page.per_page,true) !== String(per)) throw new ProviderError('invalid_response')
  const entries = BigInt(decimal(page.total_entries,true))
  const pages = BigInt(decimal(page.total_pages,true))
  const expected = (entries + BigInt(per - 1)) / BigInt(per)
  if (pages !== expected && !(entries === 0n && pages === 1n)) throw new ProviderError('invalid_response')
  return {current:decimal(page.current_page,true),entries,pages}
}

const chargePagination:NonNullable<Adapter['pagination']> = {
  maxRequests:maxChargePages,
  async read(http) {
    const data:unknown[] = []
    let expectedEntries:bigint | undefined
    for (let number = 1; number <= maxChargePages; number++) {
      const payload = object(await http.get(number))
      const rows = payload.data
      const {current,entries,pages} = pageInfo(payload.pagination,100)
      if (!Array.isArray(rows) || current !== String(number) || pages > BigInt(maxChargePages) ||
          (expectedEntries !== undefined && entries !== expectedEntries)) throw new ProviderError('invalid_response')
      expectedEntries = entries
      const expectedRows = number < pages ? 100 : Number(entries) - data.length
      if (rows.length !== expectedRows) throw new ProviderError('invalid_response')
      data.push(...rows)
      if (number >= pages) return {data}
    }
    throw new ProviderError('invalid_response')
  }
}

function chargeObservations(payload:Record<string,unknown>,ctx:ReadContext):RawMetric[] {
  if (!Array.isArray(payload.data)) throw new ProviderError('invalid_response')
  const period = previousUtcDay(ctx.asOf)
  const date = period.periodStart.slice(0,10)
  const billingAccountId = ctx.resourceId.slice('organization/'.length)
  const code = currency(ctx.billingCurrency)
  const daily = {...period,reportedDate:date,currency:code}
  const seen = new Set<string>()
  const products = new Map<string,string>()
  const documents:RawMetric[] = []
  let issued = '0', collected = '0', refunds = 0
  let issuedComplete = true, collectedComplete = true, productsComplete = true
  for (const item of payload.data) {
    const row = object(item)
    const resourceId = dimensionId('invoice',billingAccountId,row.reference)
    if (seen.has(resourceId)) throw new ProviderError('invalid_response')
    seen.add(resourceId)
    const issuedAt = instant(row.invoiced_at)
    if (issuedAt < period.periodStart || issuedAt >= period.periodEnd) continue
    if (row.state !== 'collected' && row.state !== 'refunded') throw new ProviderError('invalid_response')
    const refunded = row.state === 'refunded'
    const details = {resourceId,reportedDate:date,currency:code}
    documents.push(['invoice_refunded',refunded ? '1' : '0',{resourceId,reportedDate:date}])
    if (refunded) refunds++
    if (row.total_amount == null) {
      issuedComplete = false
      if (!refunded) collectedComplete = false
    } else {
      const amount = decimal(row.total_amount)
      issued = combineDecimals(issued,amount,'add')
      if (!refunded) collected = combineDecimals(collected,amount,'add')
      documents.push(['invoice_issued_amount',amount,{...details,costEvidence:{billingAccountId}}])
    }
    if (row.balance_amount != null) documents.push(['invoice_wallet_paid',decimal(row.balance_amount),details])
    if (row.items == null) { productsComplete = false; continue }
    if (!Array.isArray(row.items)) throw new ProviderError('invalid_response')
    for (const line of row.items) {
      const product = object(line)
      if (product.product_type == null || product.amount == null) { productsComplete = false; continue }
      addValue(products,dimensionId('product',product.product_type),product.amount)
    }
  }
  if (!documents.length) return []
  const points:RawMetric[] = []
  if (issuedComplete) points.push(['daily_issued_charges',issued,daily])
  if (collectedComplete) points.push(['daily_collected_charges',collected,daily])
  points.push(['daily_refunded_charges',String(refunds),{...period,reportedDate:date}])
  if (productsComplete) {
    for (const [resourceId,amount] of products) points.push(['daily_product_charges',amount,{...daily,resourceId}])
  }
  return [...points,...documents]
}

export const dnsimpleBilling:Adapter = {
  ...common,path:accountPath + '/billing/charges?per_page=100',pageParameter:'page',pagination:chargePagination,
  window:'previous_utc_day_padded_start_end_dates',history:'day',source:'dnsimple-billing-charges',decode:chargeObservations,
  refreshMetrics:['daily_issued_charges','daily_collected_charges','daily_outstanding','daily_refunded_charges',
    'daily_product_charges','invoice_issued_amount','invoice_wallet_paid','invoice_refunded']
}

function inventory(type:'domains'|'zones',metric:string):Adapter {
  return {...common,path:accountPath + '/' + type + '?per_page=1',source:'dnsimple-' + type,optionalPermission:true,
    refreshMetrics:[metric],decode(payload,ctx) {
      const {current,entries} = pageInfo(payload.pagination,1)
      const rows = payload.data
      if (current !== '1' || !Array.isArray(rows) || rows.length !== (entries ? 1 : 0)) throw new ProviderError('invalid_response')
      if (rows.length && 'organization/' + decimal(object(rows[0]).account_id,true) !== ctx.resourceId) throw new ProviderError('invalid_response')
      return [[metric,String(entries),{completeness:'unknown'}]]
    }}
}

function analytics(byZone:boolean):Adapter {
  const group = byZone ? 'date,zone_name' : 'date'
  const per = byZone ? 1000 : 1
  const metric = byZone ? 'daily_zone_queries' : 'daily_dns_queries'
  return {...common,source:byZone ? 'dnsimple-zone-analytics' : 'dnsimple-dns-analytics',optionalPermission:true,
    path:accountPath + '/dns_analytics?groupings=' + group + '&per_page=' + per,
    window:'previous_utc_day_sendgrid',history:'day',refreshMetrics:[metric],
    decode(payload,ctx) {
      const period = previousUtcDay(ctx.asOf)
      const date = period.periodStart.slice(0,10)
      const query = object(payload.query)
      const page = pageInfo(payload.pagination,per)
      const {headers,rows} = object(payload.data)
      if (query.groupings !== group || query.start_date !== date || query.end_date !== date ||
          'organization/' + decimal(query.account_id,true) !== ctx.resourceId || decimal(query.per_page,true) !== String(per) ||
          decimal(query.page,true) !== page.current || !['0','1'].includes(page.current) || page.pages > 1n ||
          !Array.isArray(rows) || BigInt(rows.length) !== page.entries || (!byZone && rows.length > 1) ||
          !Array.isArray(headers) || headers.length !== (byZone ? 3 : 2) || !headers.includes('volume') ||
          !headers.includes('date') || (byZone && !headers.includes('zone_name'))) throw new ProviderError('invalid_response')
      const seen = new Set<string>()
      return rows.map((row):RawMetric => {
        if (!Array.isArray(row) || row.length !== headers.length || row[headers.indexOf('date')] !== date) throw new ProviderError('invalid_response')
        const resourceId = byZone ? dimensionId('zone',row[headers.indexOf('zone_name')]) : ctx.resourceId
        if (seen.has(resourceId)) throw new ProviderError('invalid_response')
        seen.add(resourceId)
        return [metric,decimal(row[headers.indexOf('volume')],true),{...period,resourceId,reportedDate:date}]
      })
    }}
}

export const dnsimpleReports = [inventory('domains','domain_count'),inventory('zones','zone_count'),analytics(false),analytics(true)]
