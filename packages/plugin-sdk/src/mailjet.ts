import {ProviderError} from './types.ts'
import {previousUtcDay} from './time.ts'

const stats='/v3/REST/statcounters?CounterSource=ApiKey&CounterTiming='
const sentCampaigns='/v3/REST/campaignoverview?Sent=true'
export const mailjetSentCampaignPageLimit=50
export const mailjetRoutes={
  lifetime:stats+'Message&CounterResolution=Lifetime&Limit=2',
  eventDay:stats+'Event&CounterResolution=Day&Limit=2',
  messageDay:stats+'Message&CounterResolution=Day&Limit=2',
  contacts:'/v3/REST/contact?countOnly=1',
  lists:'/v3/REST/contactslist?countOnly=1',
  keys:'/v3/REST/apikey?countOnly=1',
  sentCampaignsCount:sentCampaigns+'&countOnly=1',
  sentCampaigns:sentCampaigns+'&Limit='+mailjetSentCampaignPageLimit
} as const
export function mailjetUrl(path:string,region:string|undefined,window:string|undefined,asOf:string|undefined):URL{
  const day=path===mailjetRoutes.eventDay||path===mailjetRoutes.messageDay
  if(!Object.values<string>(mailjetRoutes).includes(path)||window!==(day?'previous_utc_day_mailjet':undefined)){
    throw new ProviderError('invalid_manifest')
  }
  const url=new URL(path,region==='us'?'https://api.us.mailjet.com':'https://api.mailjet.com')
  if(day){
    if(!asOf)throw new ProviderError('invalid_manifest')
    const {periodStart,periodEnd}=previousUtcDay(asOf)
    url.searchParams.set('FromTS',String(Date.parse(periodStart)/1000))
    url.searchParams.set('ToTS',String(Date.parse(periodEnd)/1000))
  }
  return url
}
