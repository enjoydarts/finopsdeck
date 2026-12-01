import {combineDecimals,decimal,object,previousUtcMonth,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric,ReadContext} from '../src/collectors.ts'
import {dimensionId} from '../src/usage-quantities.ts'
import {balanceFields,invoiceFields,llmFields,quotas,transactionTypes} from './definition.ts'

const base = '/openapi/v1/'
const usd = {currency:'USD'} as const
const monthly = {auth:'bearer',history:'month',window:'previous_utc_month_novita_bill',allowEmpty:true} as const
const invalid = ():never=>{throw new ProviderError('invalid_response')}
type Row = Record<string,unknown>

function fixedUsd(value:unknown,places=4) {
  if (typeof value!=='string' || !/^-?(0|[1-9]\d*)$/.test(value)) return invalid()
  return decimal(value+'e-'+places)
}
function usdAmount(row:Row,precise:string,legacy:string,places=4) {
  if (row[precise]==null) return fixedUsd(row[legacy],places)
  if (typeof row[precise]!=='string' || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(row[precise])) return invalid()
  return decimal(row[precise])
}
function identifier(value:unknown) {
  if (typeof value!=='string' || !/^[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$/.test(value) || /^(?:sk|bearer)[-_]/i.test(value)) return invalid()
  return value
}
function timestamp(value:unknown,exclusiveEnd=false) {
  const ms = (Number(decimal(value,true))+(exclusiveEnd ? 1 : 0))*1000
  if (!Number.isSafeInteger(ms) || ms>8.64e15) return invalid()
  return new Date(ms).toISOString()
}
function records(value:unknown,accountField?:string) {
  if (!Array.isArray(value)) return invalid()
  const rows = value.map(object)
  if (accountField && new Set(rows.map(row=>identifier(row[accountField]))).size>1) invalid()
  return rows
}
export const novitaBalance:Adapter = {auth:'bearer',source:'novita-balance',path:base+'billing/balance/detail',
  refreshMetrics:balanceFields.map(([,id])=>id),decode(row) {
    const points = balanceFields.flatMap(([field,id]):RawMetric[]=>row[field]==null ? [] : [[id,fixedUsd(row[field]),usd]])
    return points.length ? points : invalid()
  }}

function invoiceRows(payload:Row,ctx:ReadContext) {
  const month = previousUtcMonth(ctx.asOf)
  const target = month.periodStart.slice(0,7)
  const ids = new Set<string>()
  const response = records(payload.data,'userId')
  // This endpoint can exceed pageSize and does not document stable pagination.
  if (response.length>=100) invalid()
  const rows = response.filter(row=>{
    if (typeof row.billingMonth!=='string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(row.billingMonth) || row.billingMonth<target) return invalid()
    return row.billingMonth===target
  })
  let issued = 0
  return rows.map(row=>{
    const resourceId = dimensionId('invoice',identifier(row.billId))
    if (ids.has(resourceId) || !['paid','outed','overdue','pending','voided'].includes(String(row.status))) return invalid()
    ids.add(resourceId)
    if (row.status!=='pending' && row.status!=='voided' && ++issued>1) invalid()
    const periodStart = timestamp(row.startTime)
    const periodEnd = timestamp(row.endTime,true)
    // Invoice timestamps are provider-local calendar boundaries (the official example uses UTC+08).
    const maxOffset = 14*3600_000
    if (Math.abs(Date.parse(periodStart)-Date.parse(month.periodStart))>maxOffset ||
        Math.abs(Date.parse(periodEnd)-Date.parse(month.periodEnd))>maxOffset || periodEnd>ctx.asOf) invalid()
    return {row,resourceId,billingAccountId:identifier(row.userId),periodStart,periodEnd,reportedDate:target+'-01'}
  })
}
const invoices:Adapter = {auth:'bearer',history:'month',window:'previous_utc_month_path',source:'novita-invoice',allowEmpty:true,
  path:base+'billing/monthly/bill?startMonth={yearMonth}&page=1&pageSize=100',
  refreshMetrics:[...invoiceFields.map(([, ,id])=>id),'invoice_precision_difference'],
  decode(payload,ctx) {
    return invoiceRows(payload,ctx).flatMap(({row,resourceId,periodStart,periodEnd,billingAccountId,reportedDate})=>{
      if (row.status==='pending' || row.status==='voided') return []
      if (row.grossAmountDecimal==null && row.grossAmount==null) return invalid()
      if (row.totalAmountDecimal==null && row.totalAmount==null) return invalid()
      const payable = usdAmount(row,'totalAmountDecimal','totalAmount')
      const details = {resourceId,periodStart,periodEnd,reportedDate,...usd}
      const result:RawMetric[] = []
      for (const [precise,legacy,id,places] of invoiceFields) {
        if (row[precise]==null && row[legacy]==null) continue
        const value = usdAmount(row,precise,legacy,places)
        const costEvidence = {billingAccountId,billingPeriodStart:periodStart,billingPeriodEnd:periodEnd,
          ...(value===payable ? {billedCost:value} : {})}
        result.push([id,value,id==='invoice_gross' ? {...details,costEvidence} : details])
      }
      if (row.precisionDiffDecimal!=null) {
        const difference = usdAmount(row,'precisionDiffDecimal','')
        if (difference.startsWith('-')) invalid()
        result.push(['invoice_precision_difference',difference,details])
      }
      if (!result.length) invalid()
      return result
    })
  },
  decodeWithdrawnCosts(payload,ctx) {
    return invoiceRows(payload,ctx).filter(({row})=>row.status==='voided').map(({resourceId,billingAccountId})=>({
      metricId:'novita.invoice_gross',resourceId,billingAccountId,observedAt:ctx.asOf
    }))
  }
}
function monthRows(payload:Row,ctx:ReadContext) {
  const period = previousUtcMonth(ctx.asOf)
  const rows = records(payload.bills,'userId')
  for (const row of rows) {
    if (timestamp(row.startTime)!==period.periodStart || timestamp(row.endTime,true)!==period.periodEnd) invalid()
  }
  return {rows,period}
}
const payg:Adapter = {...monthly,source:'novita-payg',path:base+'billing/bill/list?cycleType=Month&productCategory=summary',
  refreshMetrics:['monthly_payg_amount'],decode(payload,ctx) {
    const {rows,period} = monthRows(payload,ctx)
    if (!rows.length) return []
    const row = rows[0]!
    if (rows.length!==1 || row.category!=='summary' || decimal(row.billingMethod,true)!=='1') return invalid()
    return [['monthly_payg_amount',usdAmount(row,'amountDecimal','amount'),{...period,...usd}]]
  }}
type Values = Map<string,string|null>
function add(values:Values,key:string,value:string|null) {
  const old = values.get(key)
  values.set(key,old===null || value===null ? null : combineDecimals(old??'0',value,'add'))
}
function group(groups:Map<string,Values>,id:string) {
  let values = groups.get(id)
  if (!values) {values = new Map(); groups.set(id,values)}
  return values
}
function amounts(groups:Map<string,Values>,period:ReturnType<typeof previousUtcMonth>) {
  const result:RawMetric[] = []
  for (const [resourceId,values] of groups) for (const [id,value] of values) {
    if (value!==null) result.push([id,value,{...period,resourceId,...(id.endsWith('_amount') ? usd : {})}])
  }
  return result
}
const llm:Adapter = {...monthly,source:'novita-llm',path:base+'billing/bill/list?cycleType=Month&productCategory=llm',
  refreshMetrics:llmFields.map(([,id])=>id),decode(payload,ctx) {
    const {rows,period} = monthRows(payload,ctx)
    const groups = new Map<string,Values>()
    for (const row of rows) {
      if (row.category!=='llm' || decimal(row.billingMethod,true)!=='1') return invalid()
      const values = group(groups,dimensionId('product',identifier(row.productId)))
      for (const [field,id] of llmFields) add(values,id,row[field]==null ? null : decimal(row[field],true))
    }
    return amounts(groups,period)
  }}
const fixed:Adapter = {...monthly,source:'novita-fixed',path:base+'billing/bill/monthly/list',refreshMetrics:['monthly_fixed_amount'],
  decode(payload,ctx) {
    const period = previousUtcMonth(ctx.asOf)
    const groups = new Map<string,Values>()
    for (const row of records(payload.bills,'userId')) {
      const created = timestamp(row.createTime)
      if (created<period.periodStart || created>=period.periodEnd) return invalid()
      const id = dimensionId('fixed',identifier(row.productCategory),identifier(row.tradeType),decimal(row.billingMethod,true))
      add(group(groups,id),'monthly_fixed_amount',fixedUsd(row.amount))
    }
    return amounts(groups,period)
  }}
const keys:Adapter = {...monthly,source:'novita-key',path:base+'billing/apikey/bill/list?cycleType=Month',
  refreshMetrics:['monthly_key_amount','monthly_key_requests'],decode(payload,ctx) {
    const {rows,period} = monthRows(payload,ctx)
    const groups = new Map<string,Values>()
    for (const row of rows) {
      const values = group(groups,dimensionId('key',identifier(row.ownerID)))
      add(values,'monthly_key_amount',fixedUsd(row.amount))
      add(values,'monthly_key_requests',row.requestCount==null ? null : decimal(row.requestCount,true))
    }
    return amounts(groups,period)
  }}
const transactions:Adapter = {...monthly,source:'novita-transactions',window:'previous_utc_month_novita_transactions',
  path:base+'bill/transaction?pageNo=1&pageSize=100&status=success',pageParameter:'pageNo',
  refreshMetrics:transactionTypes.map(t=>'monthly_transaction_'+t),
  pagination:{maxRequests:4,async read(http) {
    const entries:unknown[] = []
    let total:number|undefined
    for (let page=1;page<=4;page++) {
      const row = object(await http.get(page))
      const count = Number(decimal(row.total,true))
      if (count>400 || (total!==undefined && count!==total) || !Array.isArray(row.data) ||
          row.data.length!==Math.min(100,count-entries.length)) return invalid()
      entries.push(...row.data)
      total = count
      if (entries.length===count) return {entries}
    }
    return invalid()
  }},
  decode(payload,ctx) {
    const period = previousUtcMonth(ctx.asOf)
    const totals:Values = new Map()
    const ids = new Set<string>()
    for (const row of records(payload.entries,'customerId')) {
      const id = identifier(row.serialNumber)
      const stamp = timestamp(row.transactionTime)
      if (ids.has(id) || stamp<period.periodStart || stamp>=period.periodEnd || row.state!=='success') return invalid()
      ids.add(id)
      const type = transactionTypes.find(t=>t===row.transactionType)
      if (type) add(totals,'monthly_transaction_'+type,fixedUsd(row.transactionAmount))
    }
    return [...totals].map(([id,value])=>[id,value,{...period,...usd}])
  }}
const limits:Adapter = {auth:'bearer',source:'novita-quotas',path:base+'user/quota/list',optionalPermission:true,
  refreshMetrics:quotas.map(([,id])=>id),decode(payload) {
    const rows = records(payload.data)
    if (decimal(payload.total,true)!==String(rows.length)) return invalid()
    const seen = new Set<string>()
    const result:RawMetric[] = []
    for (const row of rows) {
      const quota = quotas.find(([type])=>type===row.quotaType)
      if (!quota) continue
      const resourceId = dimensionId('quota',row.modal,row.productType,row.quotaObject)
      const key = resourceId+'/'+quota[0]
      if (seen.has(key)) return invalid()
      seen.add(key)
      result.push([quota[1],decimal(row.currentQuota,true),{resourceId}])
    }
    return result
  }}
export const novitaReports = [invoices,payg,llm,fixed,keys,transactions,limits] as const
