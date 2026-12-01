import {decimal, object, previousUtcDay, ProviderError, validateCredentials,
  type CollectionPage, type Manifest} from '../../plugin-sdk/src/index.ts'
import {mailgunOrigins, mailgunPaths, mailgunReportBounds, mailgunReportGroups, mailgunReportRequest,
  type MailgunRegion} from '../../plugin-sdk/src/mailgun.ts'
import {collectReports} from '../src/collection-reports.ts'
import type {Adapter, RawMetric} from '../src/collectors.ts'
import {headroom} from '../src/usage-quantities.ts'

function reportObject(value:unknown) {
  const row=object(value)
  if (row.error!=null || row.errors!=null || row.partial===true || row.incomplete===true ||
      row.has_more===true || row.next!=null || row.next_cursor!=null || row.success===false) {
    throw new ProviderError('invalid_response')
  }
  return row
}

const count=(value:unknown)=>{
  const integer=decimal(value,true)
  if (integer.startsWith('-')) throw new ProviderError('invalid_response')
  return integer
}
function makeCap(region:MailgunRegion):Adapter {
  return {path:mailgunPaths.cap,origin:mailgunOrigins[region],auth:'mailgun',
    resourceId:()=> 'region/'+region,source:'mailgun-'+region+'-custom-cap',optionalNotFound:true,
    notFoundResourceRefresh:[{
      resourceId:'region/'+region,metricIds:['mailgun.monthly_messages_sent','mailgun.monthly_custom_limit','mailgun.monthly_custom_remaining']
    }],
    decode(payload) {
      const row=reportObject(payload)
      if(row.period!=='1m') throw new ProviderError('invalid_response')
      const used=count(row.current)
      const limit=count(row.limit)
      return [['monthly_messages_sent',used],['monthly_custom_limit',limit],['monthly_custom_remaining',headroom(limit,used)]]
    }}
}

export const mailgunPrimaryAdapter=makeCap('us')

const subaccountCount:Adapter={
  path:mailgunPaths.subaccounts,origin:mailgunOrigins.us,auth:'mailgun',source:'mailgun-subaccounts',optionalPermission:true,
  decode(payload) {
    const row=reportObject(payload)
    const total=count(row.total)
    if (!Array.isArray(row.subaccounts) || row.subaccounts.length!==(total==='0'?0:1)) throw new ProviderError('invalid_response')
    if (row.subaccounts.length && (typeof object(row.subaccounts[0]).id!=='string' || !object(row.subaccounts[0]).id)) {
      throw new ProviderError('invalid_response')
    }
    return [['subaccount_count',total]]
  }
}

function reportValues(payload:Record<string,unknown>,asOf:string) {
  const row=reportObject(payload)
  const expected=mailgunReportBounds(asOf)
  if(row.resolution!=='day' || typeof row.start!=='string' || typeof row.end!=='string' ||
      Date.parse(row.start)!==Date.parse(expected.start) || Date.parse(row.end)!==Date.parse(expected.end) ||
      !Array.isArray(row.items) || (row.dimensions!==undefined &&
        (!Array.isArray(row.dimensions) || row.dimensions.length!==1 || row.dimensions[0]!=='time'))) {
    throw new ProviderError('invalid_response')
  }
  const aggregates=row.aggregates==null?undefined:reportObject(row.aggregates)
  const totals=aggregates?.metrics==null?undefined:reportObject(aggregates.metrics)
  const page=row.pagination==null?undefined:reportObject(row.pagination)
  const aggregatePresent=totals && Object.keys(totals).length>0
  const singlePage=page && count(page.skip)==='0' && count(page.total)===String(row.items.length) &&
    row.items.length<=1 && count(page.limit)!=='0'
  if(!singlePage) {
    if(aggregatePresent)return totals
    throw new ProviderError('invalid_response')
  }
  if(!row.items.length)return totals??{}
  const item=reportObject(row.items[0])
  if(!Array.isArray(item.dimensions) || item.dimensions.length!==1)throw new ProviderError('invalid_response')
  const time=object(item.dimensions[0])
  if(time.dimension!=='time' || typeof time.value!=='string' || Date.parse(time.value)!==Date.parse(expected.start)) {
    throw new ProviderError('invalid_response')
  }
  const metrics=reportObject(item.metrics)
  if(!aggregatePresent)return metrics
  for(const [key,value] of Object.entries(totals)) {
    if(metrics[key]!=null && value!=null && count(metrics[key])!==count(value)) throw new ProviderError('invalid_response')
  }
  return totals
}

function makeReports(region:MailgunRegion):Adapter[] {
  const id='region/'+region
  const products=region==='au'?[]:['usage'] as const
  return [...products,'event' as const].flatMap(kind=>mailgunReportGroups(kind,region==='au').map((fields,index):Adapter=>({
    path:mailgunPaths[kind],origin:mailgunOrigins[region],auth:'mailgun',history:'day',
    source:'mailgun-'+region+'-'+kind+'-'+(index+1),resourceId:()=>id,
    json:asOf=>mailgunReportRequest(asOf,fields),
    decode(row,ctx) {
      const period=previousUtcDay(ctx.asOf)
      const values=reportValues(row,ctx.asOf)
      return fields.flatMap((key):RawMetric[]=>{
        if(values[key]==null)return []
        if(key==='processed_count')return [['daily_billable_processed',count(values[key]),period]]
        return [[kind==='usage'?'daily_product_usage':'daily_event_count',count(values[key]),
          {...period,resourceId:id+'/'+kind+'/'+key}]]
      })
    }
  })))
}

const regions=['us','eu','au'] as const
const regionalReports=regions.flatMap(region=>[region==='us'?mailgunPrimaryAdapter:makeCap(region),...makeReports(region)])
export const mailgunSources={
  usage:regionalReports.map(report=>report.source!).filter(id=>!id.endsWith('custom-cap')),
  quotas:regions.map(region=>'mailgun-'+region+'-custom-cap')
}
export const mailgunMaxRequests=regionalReports.length+1

export function mailgunHistoryFloor(now:number) {
  const earliest=new Date(now)
  earliest.setUTCFullYear(earliest.getUTCFullYear()-1)
  return new Date(Math.ceil(earliest.getTime()/86_400_000)*86_400_000).toISOString().slice(0,10)
}

export function collectMailgun(manifest:Manifest,credentials:Record<string,string>,now:string,fetcher:typeof fetch,date?:string):Promise<CollectionPage> {
  validateCredentials(manifest,credentials)
  const asOf=date?new Date(Date.parse(date+'T00:00:00Z')+86_400_000).toISOString():now
  const enabled=regionalReports.filter(report=>(!date||!!report.history) &&
    (report.origin!==mailgunOrigins.au||!!credentials.australiaApiKey))
  const reports=date?enabled:[...enabled,subaccountCount]
  return collectReports(manifest,credentials,reports.map(adapter=>({adapter,asOf,resourceId:'account',collectedAt:date?now:undefined})),
    fetcher,date?'history':'snapshot')
}
