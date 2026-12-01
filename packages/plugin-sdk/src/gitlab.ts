import {instant,object} from './validation.ts'
import {ProviderError} from './types.ts'
export const gitlabOrigin='https://gitlab.com'
export const gitlabListPath='/api/v4/namespaces',gitlabDetailPath='/api/v4/namespaces/{organizationId}',gitlabGraphPath='/api/graphql'
export const gitlabId=/^[1-9]\d{0,18}$/,gitlabSlug=/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,254}$/
export const gitlabGid=/^gid:\/\/gitlab\/(?:Group|Namespace|Namespaces::UserNamespace|Namespaces::GroupNamespace)\/([1-9]\d{0,18})$/
export type GitlabRead={view:'list';size:1|50}|{view:'detail';selector:string}|{view:'identity'|'storage';path:string}|
  {view:'credits';path:string;month:string}|{view:'compute'|'projects';gid:string;month:string}
const scope='id rootNamespace { id }'
const operations={
  identity:['GitlabNamespaceIdentity','($path: ID!) { namespace(fullPath: $path) { '+scope+' } }'],
  storage:['GitlabStorage','($path: ID!) { namespace(fullPath: $path) { '+scope+' storageSizeLimit additionalPurchasedStorageSize rootStorageStatistics { storageSize costFactoredStorageSize buildArtifactsSize containerRegistrySize containerRegistrySizeIsEstimated dependencyProxySize lfsObjectsSize packagesSize pipelineArtifactsSize repositorySize snippetsSize uploadsSize wikiSize } } }'],
  compute:['GitlabMonthlyCompute','($gid: NamespaceID!, $month: Date!) { ciMinutesUsage(namespaceId: $gid, date: $month, first: 2) { nodes { monthIso8601 minutes sharedRunnersDuration } pageInfo { hasNextPage endCursor } } }'],
  projects:['GitlabProjectCompute','($gid: NamespaceID!, $month: Date!, $after: String) { ciMinutesProjectMonthlyUsage(namespaceId: $gid, date: $month, first: 100, after: $after) { nodes { project { id } minutes sharedRunnersDuration } pageInfo { hasNextPage endCursor } } }'],
  credits:['GitlabCredits','($path: ID!, $month: ISO8601Date!, $end: ISO8601Date!) { namespace(fullPath: $path) { '+scope+' } subscriptionUsage(namespacePath: $path, startDate: $month, endDate: $end) { enabled isOutdatedClient startDate endDate creditsUsed dailyUsage { date creditsUsed } } }']
} as const
const invalid=()=>new ProviderError('invalid_response')
export const gitlabCursor=(s:unknown):s is string=>typeof s==='string'&&s.length<=512&&/^[A-Za-z0-9+/_=.:-]+$/.test(s)
function endpointError(){throw new ProviderError('invalid_manifest')}
function listPage(url:URL,headers:Headers,size:number,page:number,payload:unknown) {
  if(!Array.isArray(payload)||payload.length>size)throw invalid()
  const positive=(s:string)=>/^\d{1,9}$/.test(s)&&String(Number(s))===s
  const value=(key:string)=>{
    const s=headers.get(key)
    if(s===null||s==='')return s
    if(!positive(s))throw invalid()
    return Number(s)
  }
  const current=value('x-page'),limit=value('x-per-page'),total=value('x-total'),pages=value('x-total-pages'),next=value('x-next-page'),prev=value('x-prev-page')
  if(current!==null&&current!==page||limit!==null&&limit!==size||typeof total==='number'&&
    (Math.min(size,Math.max(0,total-(page-1)*size))!==payload.length||typeof pages==='number'&&Math.ceil(total/size)!==pages)||
    prev!==null&&prev!==(page===1?'':page-1))throw invalid()
  const evidence:boolean[]=[]
  if(next!==null){if(next!==''&&next!==page+1)throw invalid();evidence.push(next!=='')}
  if(typeof total==='number')evidence.push(page*size<total)
  if(typeof pages==='number'){if(page>Math.max(1,pages))throw invalid();evidence.push(page<pages)}
  const links=headers.get('link')
  if(links!==null){
    const rels=new Set<string>()
    for(const part of links.split(',')){
      const parsed=/^\s*<([^<>]+)>\s*;\s*rel="(next|prev|first|last)"\s*$/.exec(part)
      if(!parsed||rels.has(parsed[2]!))throw invalid()
      rels.add(parsed[2]!)
      const target=new URL(parsed[1]!,url),num=target.searchParams.get('page')
      if(target.origin!==url.origin||target.pathname!==url.pathname||target.hash||target.username||target.password||
        !num||!positive(num)||Number(num)<1||target.searchParams.size!==url.searchParams.size||
        [...url.searchParams].some(([k,v])=>k!=='page'&&target.searchParams.get(k)!==v))throw invalid()
      if(parsed[2]==='next'&&Number(num)!==page+1||parsed[2]==='prev'&&Number(num)!==page-1||parsed[2]==='first'&&num!=='1'||
        parsed[2]==='last'&&(Number(num)<page||typeof pages==='number'&&Number(num)!==pages))throw invalid()
    }
    evidence.push(rels.has('next'))
  }
  if(evidence.some(v=>v!==evidence[0])||evidence[0]&&payload.length!==size||!evidence.length&&payload.length===size)throw invalid()
  return {rows:payload,next:Boolean(evidence[0])}
}
type Read=(url:URL,body?:string)=>Promise<{payload:unknown;headers:Headers}>
export function gitlabHttp(path:string,request:GitlabRead,asOf:string|undefined,read:Read) {
  const kind=request.view
  if(kind==='list'?(path!==gitlabListPath||![1,50].includes(request.size)):kind==='detail'?(path!==gitlabDetailPath||!gitlabSlug.test(request.selector)):
    path!==gitlabGraphPath||!Object.hasOwn(operations,kind)||'path' in request&&!gitlabSlug.test(request.path)||'gid' in request&&!gitlabGid.test(request.gid))endpointError()
  let remaining=kind==='projects'?4:1
  const seen=new Set<string>()
  return {async get(cursor?:number|string){
    if(remaining--<=0)throw new ProviderError('upstream_error')
    if(request.view==='list'){
      const page=cursor??1
      if(typeof page!=='number'||!Number.isInteger(page)||page<1||page>10000)throw new ProviderError('unsupported_cursor')
      const url=new URL(gitlabListPath,gitlabOrigin)
      url.search=new URLSearchParams({top_level_only:'true',per_page:String(request.size),page:String(page)}).toString()
      const {payload,headers}=await read(url)
      return listPage(url,headers,request.size,page,payload)
    }
    if(request.view!=='projects'&&cursor!==undefined||cursor!==undefined&&(!gitlabCursor(cursor)||seen.has(cursor)))throw new ProviderError('unsupported_cursor')
    if(typeof cursor==='string')seen.add(cursor)
    let result:{payload:unknown;headers:Headers}
    if(request.view==='detail')result=await read(new URL(gitlabListPath+'/'+encodeURIComponent(request.selector),gitlabOrigin))
    else{
      const variables:Record<string,unknown>={}
      if('path' in request)variables.path=request.path
      if('gid' in request)variables.gid=request.gid
      if('month' in request){
        if(!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(request.month)||!asOf||request.month>=instant(asOf,true).slice(0,7)+'-01')endpointError()
        variables.month=request.month
        if(request.view==='credits'){const last=new Date(request.month+'T00:00:00Z');last.setUTCMonth(last.getUTCMonth()+1,0);variables.end=last.toISOString().slice(0,10)}
      }
      if(request.view==='projects')variables.after=cursor??null
      const [operationName,query]=operations[request.view]
      result=await read(new URL(gitlabGraphPath,gitlabOrigin),JSON.stringify({operationName,query:'query '+operationName+query,variables}))
    }
    if(['link','x-next-page','x-total-pages','x-page','content-range'].some(key=>result.headers.has(key)))throw invalid()
    if(request.view==='detail')return result.payload
    const envelope=object(result.payload)
    if(Object.keys(envelope).some(k=>k!=='data'))throw invalid()
    return object(envelope.data)
  }}
}
