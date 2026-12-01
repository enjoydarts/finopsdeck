import {combineDecimals,currency,decimal,instant,previousUtcDay,previousUtcMonth,ProviderError} from '../../plugin-sdk/src/index.ts'
import {falRoutes} from '../../plugin-sdk/src/fal.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {dimensionId} from '../src/usage-quantities.ts'

function invalid():never {throw new ProviderError('invalid_response')}
function csvRecords(value:unknown):string[][] {
  if(typeof value!=='string' || !value.length) return invalid()
  const body=value.replace(/^\uFEFF/,'')
  const cells=/(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\n|$)/y
  const records:string[][]=[]
  let row:string[]=[]
  while(cells.lastIndex<body.length) {
    const match=cells.exec(body)
    if(!match) return invalid()
    row.push(match[1]===undefined?match[2]!:match[1].replaceAll('""','"'))
    if(match[3]===',') {
      if(cells.lastIndex===body.length) {row.push('');records.push(row)}
    } else {records.push(row);row=[]}
  }
  return records
}
function exactTimestamp(value:string) {
  if(/\.\d{3}\d*[1-9]\d*(?:Z|[+-]\d\d:\d\d)$/.test(value)) return invalid()
  return instant(value)
}
const axes=[['EffectiveCost','effectiveCost'],['ListCost','listCost'],['ContractedCost','contractedCost']] as const
type Group={account:string;invoice:string;subaccount:string;code:string;start:string;end:string;billed:string;
  billingStart?:string;billingEnd?:string;axes:(string|undefined)[]}
function focus(invoice:boolean):Adapter {
  return {path:invoice?falRoutes.invoice:falRoutes.estimate,auth:'key',source:invoice?'fal-focus-invoice':'fal-focus-estimate',
    history:invoice?'month':'day',optionalPermission:true,allowEmpty:true,
    refreshMetrics:invoice?['focus_invoice_billed_cost','focus_invoice_unidentified_cost']:['focus_estimated_cost'],
    decode(payload,ctx) {
      const window=invoice?previousUtcMonth(ctx.asOf):previousUtcDay(ctx.asOf)
      const {scope}=payload
      if(scope!=='organization' && scope!=='account') return invalid()
      const reportSource=scope==='organization'?'fal-organization-focus':'fal-account-focus'
      const [header,...rows]=csvRecords(payload.csv)
      if(!header || !header.every(Boolean) || new Set(header).size!==header.length) return invalid()
      const columns=new Map(header.map((key,i)=>[key,i]))
      for(const k of ['ChargePeriodStart','ChargePeriodEnd','BillingCurrency','BilledCost']) if(!columns.has(k)) return invalid()
      const groups=new Map<string,Group>()
      const invoiceRows=new Set<string>()
      const invoiceTerms=new Map<string,{code:string;start?:string;end?:string}>()
      const unresolvedCurrencies=new Set<string>(),unresolvedAccounts=new Set<string>()
      for(const cells of rows) {
        if(cells.length!==header.length) return invalid()
        const get=(k:string)=>cells[columns.get(k)??-1]??''
        const start=exactTimestamp(get('ChargePeriodStart')),end=exactTimestamp(get('ChargePeriodEnd'))
        const intersects=start<window.periodEnd && end>window.periodStart
        if(end<=start || !intersects || (!invoice && (start<window.periodStart || end>window.periodEnd))) return invalid()
        const code=currency(get('BillingCurrency'))
        const account=get('BillingAccountId').trim()?get('BillingAccountId'):''
        const invoiceId=invoice && get('InvoiceId').trim()?get('InvoiceId'):'',subaccount=invoice?'':get('SubAccountId')
        for(const id of [account,invoiceId,subaccount]) if(id && (id.length>128 || !id.isWellFormed() || /[\x00-\x1f\x7f]/.test(id))) return invalid()
        const billingStart=get('BillingPeriodStart')?exactTimestamp(get('BillingPeriodStart')):undefined
        const billingEnd=get('BillingPeriodEnd')?exactTimestamp(get('BillingPeriodEnd')):undefined
        const consistentPeriod=Boolean(billingStart && billingEnd && billingStart<billingEnd)
        if(invoice) {
          if(!account) unresolvedCurrencies.add(code)
          // Equal amounts for distinct credits, tax or usage lines are valid. Only
          // a repetition of every native column leaves the line multiplicity unknown.
          const rowKey=JSON.stringify(cells)
          if(invoiceRows.has(rowKey) || !invoiceId || !consistentPeriod || start<window.periodStart || end>window.periodEnd) {
            unresolvedAccounts.add(JSON.stringify([account,code]))
          }
          invoiceRows.add(rowKey)
          if(account && invoiceId) {
            const document=JSON.stringify([account,invoiceId]),terms=invoiceTerms.get(document)
            if(!terms) invoiceTerms.set(document,{code,start:billingStart,end:billingEnd})
            else if(terms.code!==code || terms.start!==billingStart || terms.end!==billingEnd) {
              unresolvedAccounts.add(JSON.stringify([account,terms.code]))
              unresolvedAccounts.add(JSON.stringify([account,code]))
            }
          }
        }
        const key=JSON.stringify([account,invoiceId,subaccount,code,start,end,...(invoice?[billingStart,billingEnd]:[])])
        const previous=groups.get(key)
        const billed=decimal(get('BilledCost'))
        const amounts=axes.map(([native])=>get(native)===''?undefined:decimal(get(native)))
        if(previous) {
          previous.billed=combineDecimals(previous.billed,billed,'add')
          previous.axes=previous.axes.map((v,i)=>v!==undefined && amounts[i]!==undefined?combineDecimals(v,amounts[i]!,'add'):undefined)
        } else groups.set(key,{account,invoice:invoiceId,subaccount,code,start,end,billed,billingStart,billingEnd,axes:amounts})
      }
      return Array.from(groups.values(),(g):RawMetric=>{
        const identified=invoice && !unresolvedCurrencies.has(g.code) && !unresolvedAccounts.has(JSON.stringify([g.account,g.code]))
        const key=invoice ? identified?'focus_invoice_billed_cost':'focus_invoice_unidentified_cost' : 'focus_estimated_cost'
        // Unresolved IDs have their own namespace. Include the scope of calling-account estimates for pooled customers.
        const resourceId=identified?dimensionId('billing-account',g.account,'invoice',g.invoice,'charge',g.start,g.end):
          dimensionId(invoice?'unreconciled-invoice':'focus-estimate',scope,g.account?'id:'+g.account:'none',
            g.invoice?'invoice:'+g.invoice:g.subaccount?'subaccount:'+g.subaccount:'none',g.start,g.end,
            ...(invoice?[g.billingStart??'unknown',g.billingEnd??'unknown']:[]))
        const details={currency:g.code,resourceId,periodStart:g.start,periodEnd:g.end}
        if(!identified) return [key,g.billed,{...details,quality:invoice?'actual':'estimated',coverage:'resource',
          ...(invoice?{reportedDate:new Date(Date.parse(window.periodEnd)-86400000).toISOString().slice(0,10),
            completeness:'unknown',costEvidence:{reportSource,...(g.account?{billingAccountId:g.account}:{})}}:{})}]
        const native=Object.fromEntries(axes.flatMap(([,axis],i)=>g.axes[i]!==undefined?[[axis,g.axes[i]]]:[]))
        return [key,g.billed,{...details,coverage:'resource',completeness:'complete',quality:'actual',costEvidence:{
          reportSource,billingAccountId:g.account,billedCost:g.billed,billingPeriodStart:g.billingStart,billingPeriodEnd:g.billingEnd,...native}}]
      })
    }}
}
export const falInvoice=focus(true)
export const falEstimate=focus(false)
