import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderPage,findProvider} from '../src/index.ts'
import {createProviderHttp,ProviderError} from '../../plugin-sdk/src/index.ts'

const now='2026-12-01T09:11:00Z'
const keys={apiKey:'test-token',vcs:'gh',organization:'Example'}
const orgId='73ceaf10-4970-4a26-b2ca-e8077eee88af'
const profile={id:orgId,name:'Example',slug:'gh/Example',vcs_type:'github'}
const base={total_runs:2,total_duration_secs:17,total_credits_used:0,success_rate:0.5}
const trend={total_runs:0.75,total_duration_secs:1,total_credits_used:-1,success_rate:1.5}
const summary={org_data:{metrics:{...base,throughput:0.125},trends:{...trend,throughput:0}},
  org_project_data:[{project_name:'test-repo',metrics:base,trends:trend}],all_projects:['test-repo','idle']}
const scope='organization/'+orgId
function collect(org:unknown=profile,report:unknown=summary,credentials=keys){
  return collectProviderPage('circleci',credentials,now,undefined,async(input,init)=>{
    const url=new URL(String(input))
    assert.equal(url.origin,'https://circleci.com');assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual');assert.equal(new Headers(init?.headers).get('authorization'),'Bearer test-token')
    const slug=credentials.vcs+'/'+credentials.organization
    assert.ok(['/api/v2/organization/'+slug,'/api/v2/insights/'+slug+'/summary'].includes(url.pathname))
    const account=url.pathname.includes('/organization/')
    assert.equal(url.search,account?'':'?reporting-window=last-30-days')
    const value=account?org:report
    return value instanceof Response?value:Response.json(value)
  })
}
test('CircleCI retains verified org identity, reported rolling operations, estimated credits and project detail',async()=>{
  const p=await collect(),find=(key:string)=>p.observations.find(x=>x.metricId==='circleci.'+key)
  assert.equal(find('recent_credits')?.quality,'estimated');assert.equal(find('recent_credits')?.value,'0')
  assert.equal(find('recent_runs')?.resourceId,scope);assert.equal(find('recent_runs')?.periodStart,undefined)
  assert.equal(find('recent_success_rate')?.value,'50');assert.equal(find('recent_throughput')?.value,'0.125')
  assert.equal(find('insights_project_count')?.value,'2')
  assert.equal(find('recent_project_runs')?.coverage,'resource');assert.equal(find('recent_project_runs')?.resourceId,scope+'/project/test-repo')
  assert.equal(find('recent_project_credits')?.quality,'estimated')
  assert.ok(!p.observations.some(x=>x.resourceId.endsWith('/idle')))
  const ratios=p.observations.filter(x=>x.metricId.endsWith('.recent_trend_percent_of_previous'))
  assert.ok(ratios.some(x=>x.value==='75'));assert.ok(ratios.some(x=>x.value==='150'));assert.ok(ratios.some(x=>x.value==='0'))
  assert.ok(!ratios.some(x=>x.resourceId.endsWith('/total_credits_used')))
})
test('CircleCI rejects malformed project inventory independently of valid organization totals',async()=>{
  for(const r of [{...summary,org_project_data:[...summary.org_project_data,...summary.org_project_data]},
    {...summary,all_projects:['missing']},{...summary,all_projects:['test-repo','test-repo']},
    {...summary,org_project_data:[{...summary.org_project_data[0],metrics:{...base,total_runs:'2'}}]}]){
    const p=await collect(profile,r)
    assert.ok(p.observations.some(x=>x.metricId==='circleci.recent_runs'))
    assert.ok(!p.observations.some(x=>x.metricId==='circleci.recent_project_runs'))
    assert.equal(p.sources?.find(s=>s.id==='circleci-project-insights')?.error,'invalid_response')
    assert.ok(!p.refreshMetricIds?.includes('circleci.recent_project_runs'))
  }
  const p=await collect(profile,{...summary,org_project_data:[],all_projects:null})
  assert.ok(!p.observations.some(x=>x.metricId==='circleci.insights_project_count'))
})
test('CircleCI rejects invalid responses, partial HTTP, unsupported cursors and duplicate JSON keys',async()=>{
  for(const bad of [{...summary,success:false},{...summary,next_page_token:'opaque'},{...summary,incomplete:true},
    Response.json(summary,{status:206}),Response.json(summary,{headers:{'content-range':'bytes 0-2/5'}}),
    Response.json(summary,{headers:{link:'</a>; rel="next"'}}),
    new Response(JSON.stringify(summary).replace('"total_runs":2','"total_r\\u0075ns":8,"total_runs":2'),{headers:{'content-type':'application/json'}})]){
    const p=await collect(profile,bad)
    assert.ok(!p.observations.some(x=>x.metricId==='circleci.recent_credits'))
    assert.equal(p.sources?.find(s=>s.id==='circleci-org-insights')?.status,'unavailable')
  }
})
test('CircleCI HTTP read paths reject arbitrary Insights or export writes',()=>{
  const m=findProvider('circleci')!
  for(const e of [{path:'/api/v3/usage/exports',auth:'bearer',emptyPost:true},
    {path:'/api/v2/project/{vcs}/{organization}/x',auth:'bearer'},
    {path:'/api/v2/insights/{vcs}/{organization}/summary?reporting-window=last-30-days',auth:'bearer',pageParameter:'page'}] as const){
    assert.throws(()=>createProviderHttp(m,e,keys,async()=>{throw Error()},10,now),{code:'invalid_manifest'})
  }
})
test('CircleCI identity failures hold UUID-scoped readings and preserve retry and source evidence',async()=>{
  for(const data of [{...profile,slug:'gh/Other'},{...profile,vcs_type:'bitbucket'},{...profile,id:'not-uuid'},{...profile,isSuccess:false}]){
    await assert.rejects(collect(data),{code:'invalid_response'})
  }
  await assert.rejects(collect(new Response(null,{status:403})),(e:unknown)=>e instanceof ProviderError && e.code==='unauthorized' &&
    e.sources?.every(s=>s.status==='unavailable')===true)
  await assert.rejects(collect(new Response(null,{status:403}),new Response(null,{status:429,headers:{'Retry-After':'60'}})),(e:unknown)=>
    e instanceof ProviderError && e.code==='rate_limited' && !!e.retryAt && e.sources?.find(s=>s.id==='circleci-organization')?.error==='unauthorized')
})

test('CircleCI resolves native organization aliases, preserves int64 credits, and validates project-list zero',async()=>{
  const credentials={...keys,vcs:'circleci',organization:orgId}
  const native={...profile,slug:'circleci/'+orgId}
  const data={...summary,org_project_data:[],all_projects:[]}
  const raw=JSON.stringify(data).replace('"total_credits_used":0','"total_credits_used":9223372036854775807')
  const p=await collect(native,new Response(raw,{headers:{'content-type':'application/json'}}),credentials)
  assert.equal(p.observations.find(x=>x.metricId==='circleci.recent_credits')?.value,'9223372036854775807')
  assert.equal(p.observations.find(x=>x.metricId==='circleci.insights_project_count')?.value,'0')
  await assert.rejects(collect({...native,id:'af2af703-c111-40ef-bbe3-beff9eee55a1'},summary,credentials),{code:'invalid_response'})
})
