import {instant,previousUtcDay,ProviderError,validateCredentials,type CollectionPage,type Manifest} from '../../plugin-sdk/src/index.ts'
import {collectReports} from '../src/collection-reports.ts'
import type {Adapter} from '../src/collectors.ts'
import {decodeMetrics,decodeUsage} from './data.ts'
import {emailMetrics,resendQuotas,usageMetrics} from './definition.ts'

export const resendUsageAdapter:Adapter={
  auth:'bearer',path:'/usage',source:'resend-team-usage',
  decode:(row,ctx)=>decodeUsage(row,ctx.asOf),
  decodeResourceRefresh(row){
    const families=['daily','monthly',...resendQuotas.filter(([id])=>Object.hasOwn(row,id)).map(([id])=>id)]
    const ids=usageMetrics.map(([id])=>id).filter(id=>families.some(prefix=>id.startsWith(prefix+'_'))||
      id==='ai_credit_next_increase_seconds'&&Object.hasOwn(row,'ai_credits')||
      id.startsWith('rate_limit_')&&Object.hasOwn(row,'rate_limit'))
    return [{resourceId:'account',metricIds:ids.map(id=>'resend.'+id)}]
  }
}

function metricsAdapter(day:string,domain:boolean):Adapter{
  const key=domain?'domain':'account'
  const prefix=domain?'domain_metrics_daily_':'metrics_daily_'
  return {
    auth:'bearer',path:'/emails/metrics',resendRead:key,source:domain?'resend-domain-metrics':'resend-email-metrics',
    allowEmpty:true,decode:row=>decodeMetrics(row,day,domain),
    decodeResourceRefresh:()=>[{resourceId:domain?'domain':'account',...(domain?{descendants:true}:{}),
      metricIds:emailMetrics.map(field=>'resend.'+prefix+field)}]
  }
}

export async function collectResendPage(manifest:Manifest,credentials:Record<string,string>,at:string,fetcher:typeof fetch=fetch,
  cursor?:string,date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
  if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
  validateCredentials(manifest,credentials)
  at=instant(at,true)
  const day=date??previousUtcDay(at).periodStart.slice(0,10)
  const start=instant(day+'T00:00:00Z',true)
  const end=new Date(Date.parse(start)+86400000).toISOString()
  if(end>at)throw new ProviderError('invalid_timestamp')
  const receipt=receivedAt??(()=>at)
  const reports=[...(date===undefined?[{adapter:resendUsageAdapter,asOf:at}]:[]),
    {adapter:metricsAdapter(day,false),asOf:end},{adapter:metricsAdapter(day,true),asOf:end}]
  return collectReports(manifest,credentials,reports.map(report=>({...report,resourceId:'account',receivedAt:receipt})),fetcher,
    date===undefined?'snapshot':'history')
}
