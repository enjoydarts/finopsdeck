import {previousUtcDay} from './time.ts'
import {ProviderError} from './types.ts'
import {instant} from './validation.ts'
export const mailersendOrigin='https://api.mailersend.com'
export const mailersendEvents=['queued','sent','delivered','soft_bounced','hard_bounced','deferred','opened','clicked','unsubscribed',
  'spam_complaints','survey_opened','survey_submitted','opened_unique','clicked_unique','suppressed'] as const
export const mailersendAnalyticsPath='/v1/analytics/date'
export const mailersendDomainId=/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
export type MailersendRead={domainId:string}|{page:number}
export function mailersendUrl(path:string,window:string|undefined,scope:MailersendRead|undefined,asOf?:string){
  const url=new URL(path,mailersendOrigin)
  if((path==='/v1/account'||path==='/v1/api-quota')&&scope===undefined&&window===undefined)return url
  if(path==='/v1/domains'&&window===undefined&&scope&&'page' in scope&&Number.isSafeInteger(scope.page)&&scope.page>=1&&scope.page<=99999){
    url.searchParams.set('page',String(scope.page));url.searchParams.set('limit','10');return url
  }
  if(path===mailersendAnalyticsPath&&window==='previous_utc_day_mailersend'&&(!scope||'domainId' in scope&&mailersendDomainId.test(scope.domainId))){
    const period=previousUtcDay(instant(asOf,true))
    url.searchParams.set('group_by','days')
    for(const event of mailersendEvents)url.searchParams.append('event[]',event)
    url.searchParams.set('date_from',period.periodStart);url.searchParams.set('date_to',new Date(Date.parse(period.periodEnd)-1000).toISOString())
    if(scope)url.searchParams.set('domain_id',scope.domainId)
    return url
  }
  throw new ProviderError('invalid_manifest')
}
