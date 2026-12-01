import {ProviderError} from './types.ts'
import {previousUtcDay} from './time.ts'

export const sentryOrigins = {global:'https://sentry.io',us:'https://us.sentry.io',de:'https://de.sentry.io'} as const
export const sentryProjectId = /^[1-9]\d{0,19}$/
export const sentryPageSize=2
export const sentryInventoryPath='/api/0/organizations/{organization}/projects/?per_page='+sentryPageSize
const cursorPattern=/^\d{1,30}:\d{1,12}:[01]$/
const invalid=()=>new ProviderError('invalid_response')
export const sentryQueries=[
  {id:'sentry-attachment-bytes',categories:['attachment'],field:'sum(quantity)',suffix:'attachment_bytes'},
  {id:'sentry-attachment-count',categories:['attachment'],field:'sum(times_seen)',suffix:'attachments'},
  {id:'sentry-event-count',categories:['error','transaction','replay','profile','profile_chunk','profile_chunk_ui','monitor'],field:'sum(quantity)',suffix:'events'},
  {id:'sentry-profile-duration',categories:['profile_duration'],field:'sum(quantity)',suffix:'ms'},
  {id:'sentry-profile-duration-ui',categories:['profile_duration_ui'],field:'sum(quantity)',suffix:'ms'}
] as const
export function sentryStatsPath(query:typeof sentryQueries[number],project:boolean) {
  const filter=project?'project={projectId}&':''
  return '/api/0/organizations/{organization}/stats_v2/?'+filter+'category='+query.categories.join('&category=')+
    '&field='+query.field+'&groupBy=category&groupBy=outcome&interval=1d'
}
const routes=sentryQueries.flatMap(q=>[sentryStatsPath(q,true),sentryStatsPath(q,false)])
export function sentryUrl(path:string,values:Record<string,string>,asOf?:string,cursor?:number|string) {
  const region=values.apiRegion ?? 'global'
  if(!Object.hasOwn(sentryOrigins,region) || values.apiRegion==='global') throw new ProviderError('invalid_credentials')
  if(path!==sentryInventoryPath && !routes.includes(path)) throw new ProviderError('invalid_manifest')
  const project=path.includes('{projectId}')
  if(project && !sentryProjectId.test(values.projectId ?? '')) throw new ProviderError('invalid_credentials')
  const url=new URL(path.replace('{organization}',values.organization!).replace('{projectId}',values.projectId ?? ''),sentryOrigins[region as keyof typeof sentryOrigins])
  if(cursor!==undefined) {
    if(path!==sentryInventoryPath || typeof cursor!=='string' || !cursorPattern.test(cursor) || !cursor.endsWith(':0')) throw new ProviderError('unsupported_cursor')
    url.searchParams.set('cursor',cursor)
  }
  if(path!==sentryInventoryPath) {
    if(!asOf) throw new ProviderError('invalid_timestamp')
    const day=previousUtcDay(asOf)
    url.searchParams.set('start',day.periodStart)
    url.searchParams.set('end',day.periodEnd)
  }
  return url
}

export function sentryNext(header:string|null,requested:URL):string|undefined {
  if(!header) throw invalid()
  const relations=new Map<string,{cursor:string;more:boolean}>()
  for(const line of header.split(',')){
    const parts=line.trim().split(/\s*;\s*/)
    const target=parts.shift()?.match(/^<([^<>]+)>$/)?.[1]
    if(!target || !URL.canParse(target)) throw invalid()
    const url=new URL(target),attrs=new Map<string,string>()
    for(const param of parts){
      const match=/^(rel|results|cursor)="([^"]+)"$/.exec(param)
      if(!match || attrs.has(match[1]!)) throw invalid()
      attrs.set(match[1]!,match[2]!)
    }
    const rel=attrs.get('rel'),results=attrs.get('results'),cursor=url.searchParams.get('cursor')
    if(!rel || !['previous','next'].includes(rel) || relations.has(rel) || !['true','false'].includes(results ?? '') ||
      !cursor || !cursorPattern.test(cursor) || !cursor.endsWith(rel==='next'?':0':':1') ||
      attrs.has('cursor') && attrs.get('cursor')!==cursor ||
      url.origin!==requested.origin || url.pathname!==requested.pathname || url.username || url.password || url.hash ||
      [...url.searchParams.keys()].some(k=>!['cursor','per_page'].includes(k) || url.searchParams.getAll(k).length!==1) ||
      url.searchParams.has('per_page') && url.searchParams.get('per_page')!==String(sentryPageSize)) throw invalid()
    relations.set(rel,{cursor,more:results==='true'})
  }
  const next=relations.get('next')
  if(!next || next.more && requested.searchParams.get('cursor')===next.cursor) throw invalid()
  return next.more?next.cursor:undefined
}
