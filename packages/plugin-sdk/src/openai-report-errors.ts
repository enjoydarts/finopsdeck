import {ProviderError} from './types.ts'
import {object} from './validation.ts'

const reports=new Set([
 '/v1/organization/costs','/v1/organization/spend_limit','/v1/organization/spend_alerts',
 ...['completions','decisions','embeddings','moderations','images','audio_speeches','audio_transcriptions',
  'vector_stores','code_interpreter_sessions','file_search_calls','web_search_calls'].map(report=>'/v1/organization/usage/'+report)
])
export function isOpenAIReport(url:URL){
 return url.origin==='https://api.openai.com'&&reports.has(url.pathname)
}
const billingCodes=new Set(['insufficient_quota','organization_spend_limit_exceeded','project_spend_limit_exceeded',
 'organization_usage_limit_exceeded','credit_balance_exhausted'])

function resetMilliseconds(value:string|null){
 if(!value||value.length>64)return undefined
 const duration=/^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/.exec(value)
 if(!duration)return undefined
 const [,days,hours,minutes,seconds,ms]=duration
 const result=Math.ceil(Number(days??0)*86400000+Number(hours??0)*3600000+Number(minutes??0)*60000+Number(seconds??0)*1000+Number(ms??0))
 return Number.isSafeInteger(result)?result:undefined
}
export function openaiReportError(response:Response,body:unknown,retryAfter:number|undefined){
 let code:unknown
 try{code=object(object(body).error).code}catch{/* An empty or non-JSON 429 is still a throttle. */}
 if(response.status===429&&typeof code==='string'&&billingCodes.has(code))return new ProviderError('billing_limit',undefined,429)
 const now=Date.now()
 const candidates=retryAfter===undefined?[]:[retryAfter]
 const milliseconds=response.headers.get('retry-after-ms')
 if(milliseconds&&/^\d+(?:\.\d+)?$/.test(milliseconds))candidates.push(now+Math.ceil(Number(milliseconds)))
 const remaining=response.headers.get('x-ratelimit-remaining-requests')
 if(remaining===null||remaining.trim()==='0'){
  const delay=resetMilliseconds(response.headers.get('x-ratelimit-reset-requests'))
  if(delay!==undefined)candidates.push(now+delay)
 }
 const deadlines=candidates.filter(Number.isSafeInteger)
 return new ProviderError(response.status===429?'rate_limited':'upstream_error',deadlines.length?Math.max(...deadlines):undefined,response.status)
}
