import {createProviderHttp,currency,decimal,instant,JsonNumber,object,ProviderError,type CollectionPage,type Manifest} from '../../plugin-sdk/src/index.ts'
import {gandiDomainsPath,gandiInfoPath,gandiMaxDomainPages,gandiOrganizationsPath} from '../../plugin-sdk/src/gandi.ts'
import {collectReports} from '../src/collection-reports.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'

const invalid=()=>new ProviderError('invalid_response')
const uuid=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const infoKeys=['account_balance','prepaid_warning_threshold','rolling_12_month_purchases','uninvoiced_term_orders','prepaid_monthly_invoice','price_grid']
const domainKeys=['domain_count','domain_autorenew_count','domain_autorenew_enabled','domain_days_until_registry_expiry']
function row(value:unknown){
  const data=object(value)
  const hints=/^(?:cause|code|errors?|message|(?:is)?(?:incomplete|partial(?:result)?|truncated)|next.*|cursor|hasmore|hasnext(?:page)?|pagination|pageinfo|meta)$/
  for(const [key,flag] of Object.entries(data)){
    const normalized=key.replaceAll('_','').toLowerCase()
    if(hints.test(normalized)||/^(?:is)?(?:success|complete)$/.test(normalized)&&flag!==true) throw invalid()
  }
  return data
}
function number(value:unknown){
  if(!(value instanceof JsonNumber)) throw invalid()
  return decimal(value)
}
const organization=(values:Readonly<Record<string,string>>)=>'organization/'+values.organizationId

export const gandiBilling:Adapter={auth:'bearer',path:gandiInfoPath,source:'gandi-billing-info',resourceId:organization,refreshMetrics:infoKeys,
  decode(payload,ctx){
    const info=row(payload),grid=info.grid
    if(typeof grid!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/.test(grid)) throw invalid()
    const annual=number(info.annual_balance),outstanding=number(info.outstanding_amount)
    const metrics:RawMetric[]=[]
    if(info.prepaid!=null){
      const prepaid=row(info.prepaid),code=currency(prepaid.currency)
      const created=prepaid.created_at==null?undefined:instant(prepaid.created_at)
      const updated=prepaid.updated_at==null?undefined:instant(prepaid.updated_at)
      if(created&&created>ctx.asOf||updated&&(updated>ctx.asOf||created&&updated<created)) throw invalid()
      const details={currency:code,providerUpdatedAt:updated}
      metrics.push(['account_balance',number(prepaid.amount),details])
      if(prepaid.warning_threshold!=null){
        const threshold=number(prepaid.warning_threshold)
        if(threshold.startsWith('-')) throw invalid()
        metrics.push(['prepaid_warning_threshold',threshold,details])
      }
    }
    if(ctx.billingCurrency){
      const details={currency:currency(ctx.billingCurrency)}
      metrics.push(['rolling_12_month_purchases',annual,details],['uninvoiced_term_orders',outstanding,details])
    }
    if(info.prepaid_monthly_invoice!=null){
      if(typeof info.prepaid_monthly_invoice!=='boolean') throw invalid()
      metrics.push(['prepaid_monthly_invoice',info.prepaid_monthly_invoice?'1':'0'])
    }
    metrics.push(['price_grid','1',{resourceId:ctx.resourceId+'/grid/'+grid,coverage:'resource'}])
    return metrics
  }
}

const domains:Adapter={auth:'bearer',path:gandiDomainsPath,source:'gandi-domain-inventory',resourceId:organization,
  pagination:{maxRequests:gandiMaxDomainPages,read:http=>http.get()},refreshMetrics:domainKeys,optionalPermission:true,
  decode(){throw invalid()},
  decodeResponse(payload,ctx){
    if(!Array.isArray(payload)) throw invalid()
    const ids=new Set<string>(),metrics:RawMetric[]=[]
    let autorenew=0
    for(const entry of payload){
      const domain=row(entry)
      if(typeof domain.id!=='string'||!uuid.test(domain.id)||typeof domain.autorenew!=='boolean') throw invalid()
      const id=domain.id.toLowerCase()
      if(ids.has(id)||domain.sharing_id!=null&&(typeof domain.sharing_id!=='string'||'organization/'+domain.sharing_id.toLowerCase()!==ctx.resourceId.toLowerCase())) throw invalid()
      ids.add(id)
      const details={resourceId:ctx.resourceId+'/domain/'+id,coverage:'resource' as const}
      metrics.push(['domain_autorenew_enabled',domain.autorenew?'1':'0',details])
      if(domain.autorenew) autorenew++
      const expiry=domain.dates==null?undefined:row(domain.dates).registry_ends_at
      if(expiry!=null){
        const remaining=Math.max(0,Math.ceil((Date.parse(instant(expiry))-Date.parse(ctx.asOf))/86_400_000))
        metrics.push(['domain_days_until_registry_expiry',String(remaining),details])
      }
    }
    const visible={completeness:'unknown' as const}
    return [['domain_count',String(ids.size),visible],['domain_autorenew_count',String(autorenew),visible],...metrics]
  }
}

async function discoverOrganization(manifest:Manifest,values:Record<string,string>,asOf:string,fetcher:typeof fetch){
  try {
    const list=await createProviderHttp(manifest,{auth:'bearer',path:gandiOrganizationsPath},values,fetcher,undefined,asOf).get()
    if(!Array.isArray(list)||list.length!==1) throw invalid()
    const id=row(list[0]).id
    if(typeof id!=='string'||!uuid.test(id)) throw invalid()
    return id.toLowerCase()
  } catch(cause) {
    const error=cause instanceof ProviderError?cause:new ProviderError('upstream_error')
    throw new ProviderError(error.code,error.retryAt,error.httpStatus,[{id:'gandi-organizations',status:'unavailable',error:error.code}])
  }
}

export async function collectGandi(manifest:Manifest,values:Record<string,string>,asOf:string,fetcher:typeof fetch,receivedAt?:()=>string):Promise<CollectionPage>{
  const discovered=values.organizationId===undefined
  const organizationId=values.organizationId??await discoverOrganization(manifest,values,asOf,fetcher)
  const scoped={...values,organizationId:uuid.test(organizationId)?organizationId.toLowerCase():organizationId}
  const source={id:'gandi-organizations',status:'available' as const}
  try{
    const page=await collectReports(manifest,scoped,[gandiBilling,domains].map(adapter=>({adapter,asOf,receivedAt,resourceId:organization(scoped)})),fetcher)
    const inventory=page.sources?.some(s=>s.id==='gandi-domain-inventory'&&s.status==='available')
    const resources=inventory?page.observations.filter(p=>p.metricId==='gandi.domain_autorenew_enabled')
      .map(p=>({id:p.resourceId,name:p.resourceId.split('/').at(-1)!})):undefined
    return {...page,resources,sources:discovered?[source,...page.sources??[]]:page.sources}
  } catch(cause) {
    if(!discovered||!(cause instanceof ProviderError)) throw cause
    throw new ProviderError(cause.code,cause.retryAt,cause.httpStatus,[source,...cause.sources??[]])
  }
}
