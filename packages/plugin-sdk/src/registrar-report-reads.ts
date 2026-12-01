import type {Endpoint} from './http.ts'
import {ProviderError,type Manifest} from './types.ts'
import {instant} from './validation.ts'

const namesiloOrigin='https://www.namesilo.com'
const dynadotOrigin='https://api.dynadot.com'
const base='/apibatch/'
const legacy='/api3.json?command='
const namesiloReads=['getAccountBalance','listOrders','orderDetails','listDomains','portfolioList','countExpiringDomains']
const dynadotReads=['get_account_balance','list_domain','tld_price','order_list']
const invalid=()=>new ProviderError('invalid_manifest')
const dayMs=86_400_000

export function isRegistrarReport(manifest:Manifest,endpoint:Endpoint){
  return manifest.id==='namesilo'||manifest.id==='dynadot'||endpoint.auth==='namesilo-report-read'||endpoint.auth==='dynadot-report-read'||
    [endpoint.nameSiloDate,endpoint.nameSiloOrderId,endpoint.nameSiloPage,endpoint.dynadotDate,endpoint.dynadotPage].some(value=>value!==undefined)
}

function date(value:string|undefined){
  if(!value||!/^\d{4}-\d\d-\d\d$/.test(value))throw invalid()
  try { return instant(value+'T00:00:00Z',true) }
  catch { throw invalid() }
}

function namesiloUrl(endpoint:Endpoint,apiKey:string){
  const {path,nameSiloDate,nameSiloOrderId,nameSiloPage}=endpoint
  if(!namesiloReads.some(read=>path===base+read)||
    (nameSiloDate!==undefined)!==(path===base+'listOrders')||
    (nameSiloOrderId!==undefined)!==(path===base+'orderDetails')||
    (nameSiloPage!==undefined)!==(path===base+'listDomains'))throw invalid()
  const url=new URL(path,namesiloOrigin)
  url.searchParams.set('version','1')
  url.searchParams.set('type','json')
  url.searchParams.set('key',apiKey)
  if(nameSiloDate!==undefined){
    const start=Date.parse(date(nameSiloDate))
    // Adjacent boundary seconds include the chosen native reporting day under either endpoint inclusivity.
    const wallClock=(time:number)=>new Date(time).toISOString().slice(0,19).replace('T',' ')
    url.searchParams.set('date_from',wallClock(start-1000))
    url.searchParams.set('date_to',wallClock(start+dayMs))
  }
  if(nameSiloOrderId!==undefined){
    if(typeof nameSiloOrderId!=='string'||!/^[1-9]\d{0,29}$/.test(nameSiloOrderId))throw invalid()
    url.searchParams.set('order_number',nameSiloOrderId)
  }
  if(nameSiloPage!==undefined){
    if(!Number.isInteger(nameSiloPage)||nameSiloPage<1||nameSiloPage>1000)throw invalid()
    url.searchParams.set('page',String(nameSiloPage))
    url.searchParams.set('pageSize','100')
  }
  if(path===base+'countExpiringDomains')url.searchParams.set('daysCount','100')
  return url
}

function dynadotUrl(endpoint:Endpoint,apiKey:string){
  const {path,dynadotDate,dynadotPage}=endpoint
  if(!dynadotReads.some(read=>path===legacy+read)||
    (dynadotDate!==undefined)!==(path===legacy+'order_list')||
    (dynadotPage!==undefined&&path!==legacy+'list_domain'))throw invalid()
  const url=new URL(path,dynadotOrigin)
  if(dynadotDate!==undefined){
    const center=Date.parse(date(dynadotDate))
    const nativeDate=(time:number)=>new Date(time).toISOString().slice(0,10).replaceAll('-','/')
    url.searchParams.set('search_by','date_range')
    url.searchParams.set('start_date',nativeDate(center-dayMs))
    url.searchParams.set('end_date',nativeDate(center+dayMs))
  }
  if(path===legacy+'list_domain'||path===legacy+'tld_price'){
    if(dynadotPage!==undefined){
      if(!Number.isInteger(dynadotPage)||dynadotPage<0||dynadotPage>99)throw invalid()
      url.searchParams.set('page_index',String(dynadotPage))
    }
    url.searchParams.set('count_per_page',path===legacy+'tld_price'?'1':'50')
    url.searchParams.set('sort','NameAsc')
  }
  url.searchParams.set('key',apiKey)
  return url
}

export function registrarReportRead(manifest:Manifest,endpoint:Endpoint,credentials:Readonly<Record<string,string>>){
  const namesilo=manifest.id==='namesilo'
  if(!namesilo&&manifest.id!=='dynadot'||endpoint.auth!==(namesilo?'namesilo-report-read':'dynadot-report-read')||
    [endpoint.origin,endpoint.window,endpoint.pageParameter,endpoint.json,endpoint.emptyPost,endpoint.graphql,endpoint.responseFormat,
      endpoint.awsOperation,endpoint.awsNextToken,endpoint.resendRead,endpoint.dataForSeoRead,endpoint.telnyxRead,endpoint.mailersendRead,
      endpoint.gitlabRead,endpoint.hostingerRead,endpoint.plivoRead,endpoint.mistralUsage,endpoint.ociGrouping,endpoint.moonshotRead,
      endpoint.algoliaIndex,endpoint.segmentRead,endpoint.sendGridDate,endpoint.sendGridOffset,endpoint.sendGridSubusers,
      endpoint.sendGridSubuser,endpoint.mailtrapDate,endpoint.bulkSmsDate,endpoint.bulkSmsBeforeId,
      endpoint.aimlapiDate,endpoint.aimlapiLedger,endpoint.aimlapiScope,endpoint.aimlapiKeyPrefix].some(value=>value!==undefined)||
    (namesilo?[endpoint.dynadotDate,endpoint.dynadotPage]:[endpoint.nameSiloDate,endpoint.nameSiloOrderId,endpoint.nameSiloPage])
      .some(value=>value!==undefined))throw invalid()
  if(!credentials.apiKey)throw new ProviderError('invalid_credentials')
  const url=namesilo?namesiloUrl(endpoint,credentials.apiKey):dynadotUrl(endpoint,credentials.apiKey)
  if(!manifest.allowedOrigins.includes(url.origin))throw invalid()
  return {url,init:{method:'GET',headers:{accept:'application/json'}}}
}
