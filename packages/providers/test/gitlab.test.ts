import assert from 'node:assert/strict'
import test from 'node:test'
import {findProvider} from '../src/index.ts'
import {collectGitlabPage,listGitlabResources} from '../gitlab/adapter.ts'
const manifest=findProvider('gitlab')!,now='2026-12-03T12:00:00.000Z',credentials={apiKey:'example'}
const root={id:34,kind:'group',parent_id:null,full_path:'fixture-only',plan:'premium',trial:false,seats_in_use:5,
  billable_members_count:null,max_seats_used:8,projects_count:2,root_repository_size:256,
  ci_minutes_usage:{total_minutes_used:450,monthly_minutes_used:400,purchased_minutes_used:50}}
const scope={id:'gid://gitlab/Group/34',rootNamespace:{id:'gid://gitlab/Group/34'}}
const info={hasNextPage:false,endCursor:null}
type Reply=(operation:string,body:any,url:URL)=>Response|undefined
function api(reply:Reply=()=>undefined):typeof fetch{
  return async(input,init)=>{
    const u=new URL(String(input));assert.equal(u.origin,'https://gitlab.com')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer example')
    assert.equal(init?.redirect,'manual')
    if(u.pathname.startsWith('/api/v4/namespaces')){
      assert.equal(init?.method,'GET')
      if(u.pathname.endsWith('/34'))return reply('detail',null,u)??Response.json(root)
      assert.equal(u.pathname,'/api/v4/namespaces');assert.equal(u.searchParams.get('top_level_only'),'true')
      return reply('list',null,u)??Response.json([root],{headers:{'X-Page':'1','X-Next-Page':'','X-Total-Pages':'1'}})
    }
    assert.equal(init?.method,'POST');assert.equal(u.pathname,'/api/graphql')
    const b=JSON.parse(String(init?.body)),op=b.operationName;
    const injected=reply(op,b,u);if(injected)return injected
    const d=b.variables.month??'2026-11-01'
    switch(op){
      case 'GitlabNamespaceIdentity':return Response.json({data:{namespace:scope}})
      case 'GitlabStorage':return Response.json({data:{namespace:{...scope,storageSizeLimit:1000,additionalPurchasedStorageSize:0,
        rootStorageStatistics:{storageSize:400,costFactoredStorageSize:390,containerRegistrySize:12,containerRegistrySizeIsEstimated:true,repositorySize:256}}}})
      case 'GitlabMonthlyCompute':return Response.json({data:{ciMinutesUsage:{nodes:[{monthIso8601:d,minutes:75,sharedRunnersDuration:230}],pageInfo:info}}})
      case 'GitlabProjectCompute':return Response.json({data:{ciMinutesProjectMonthlyUsage:{nodes:[{project:{id:'gid://gitlab/Project/8'},
        minutes:0,sharedRunnersDuration:4}],pageInfo:info}}})
      case 'GitlabCredits':return Response.json({data:{namespace:scope,subscriptionUsage:{enabled:true,isOutdatedClient:false,startDate:d,endDate:b.variables.end,creditsUsed:0.125,dailyUsage:[{date:d,creditsUsed:0.125}]}}})
      default:assert.fail(op)
    }
  }
}
test('GitLab scopes current readings, dated compute usage and credits to the verified namespace and project',async()=>{
  const p=await collectGitlabPage(manifest,credentials,now,api())
  const get=(k:string)=>p.observations.find(o=>o.metricId==='gitlab.'+k)
  assert.equal(get('used_seats')?.resourceId,'namespace/34');assert.equal(get('billable_members'),undefined)
  assert.equal(get('compute_minutes')?.value,'450');assert.equal(get('subscription_credits_used')?.value,'0.125')
  assert.equal(get('closed_month_compute_minutes')?.value,'75')
  assert.equal(get('closed_month_project_compute_minutes')?.resourceId,'namespace/34/project/8')
  assert.equal(get('closed_month_project_compute_minutes')?.value,'0')
  assert.equal(get('closed_month_runner_seconds')?.unit,'seconds')
  assert.equal(get('closed_month_compute_minutes')?.reportedDate,'2026-11-01')
  assert.equal(get('storage_bytes')?.value,'400')
  assert.equal(p.observations.find(o=>o.resourceId.endsWith('/storage/containerRegistrySize'))?.quality,'estimated')
  assert.ok(p.observations.every(o=>o.currency===undefined && o.kind!=='cost'))
})
test('GitLab rejects wrong selected namespace, subgroups and pagination ambiguity',async()=>{
  for(const row of [{...root,id:37},{...root,parent_id:12},{...root,error:'partial'}]){
    await assert.rejects(listGitlabResources(manifest,{...credentials,organizationId:'34'},now,api(()=>Response.json(row))),{code:'invalid_response'})
  }
})
test('GitLab keeps personal namespaces, permission omissions and zeros separate from group quotas',async()=>{
  const personal={id:34,kind:'user',parent_id:null,full_path:'private-user-login',projects_count:0,root_repository_size:0,billable_members_count:null}
  const p=await collectGitlabPage(manifest,{...credentials,organizationId:'34'},now,api((op)=>op==='detail'?Response.json(personal):new Response(null,{status:403})))
  assert.deepEqual(p.observations.map(x=>[x.metricId,x.value]),[['gitlab.repository_bytes','0'],['gitlab.project_count','0']])
  assert.ok(!JSON.stringify(p).includes('private-user-login'))
})
test('GitLab rejects changed scope, wrong history month, error envelopes and an outdated credits client independently',async()=>{
  const response=await collectGitlabPage(manifest,credentials,now,api((op,body)=>{
    if(op==='GitlabStorage')return Response.json({data:{namespace:{...scope,id:'gid://gitlab/Group/35'}}})
    if(op==='GitlabMonthlyCompute')return Response.json({data:{ciMinutesUsage:{nodes:[{monthIso8601:'2026-09-01',minutes:99}],pageInfo:info}}})
    if(op==='GitlabProjectCompute')return Response.json({data:{ciMinutesProjectMonthlyUsage:{nodes:[],pageInfo:info}},errors:[{message:'partial'}]})
    if(op==='GitlabCredits')return Response.json({data:{namespace:scope,subscriptionUsage:{
      enabled:true,isOutdatedClient:true,startDate:body.variables.month,endDate:body.variables.end,creditsUsed:400}}})
  }))
  assert.ok(response.observations.every(o=>!o.metricId.includes('closed_month')&&!o.metricId.includes('subscription_credits')&&!o.metricId.includes('storage_bytes')))
  assert.ok(response.observations.some(o=>o.metricId==='gitlab.compute_minutes'))
  assert.ok(response.sources?.some(s=>s.id==='namespace/34/gitlab-project-compute'&&s.status==='unavailable'))
})
test('GitLab project pagination failure never publishes a partial project set or retires surviving measurements',async()=>{
  for(const problem of ['duplicate-id','repeated-cursor','over-budget','healthy']){
    let calls=0
    const p=await collectGitlabPage(manifest,credentials,now,api((op,body)=>{
      if(op!=='GitlabProjectCompute')return
      calls++
      if(calls===1)assert.equal(body.variables.after,null)
      const next=problem==='over-budget'||problem==='repeated-cursor'||calls===1
      const pid=problem==='duplicate-id'?1:calls
      return Response.json({data:{ciMinutesProjectMonthlyUsage:{
        nodes:[{project:{id:'gid://gitlab/Project/'+pid},minutes:pid,sharedRunnersDuration:1}],
        pageInfo:{hasNextPage:next,endCursor:problem==='repeated-cursor'?'same':'cursor-'+calls}}}})
    }))
    assert.equal(calls,problem==='over-budget'?4:2,problem)
    assert.equal(p.observations.filter(x=>x.metricId.endsWith('closed_month_project_compute_minutes')).length,problem==='healthy'?2:0)
    assert.ok(p.observations.some(x=>x.metricId.endsWith('.closed_month_compute_minutes')))
    if(problem!=='healthy')assert.ok(!p.refreshResourceMetrics?.some(r=>r.resourceId==='namespace/34/project'))
  }
})
test('GitLab history pins the requested calendar month and rejects duplicate credit days while retaining the monthly total',async()=>{
  const queries:string[]=[]
  const p=await collectGitlabPage(manifest,credentials,now,api((op,b)=>{
    queries.push(op)
    if(op==='GitlabCredits')return Response.json({data:{namespace:scope,subscriptionUsage:{
      enabled:true,isOutdatedClient:false,startDate:b.variables.month,endDate:b.variables.end,creditsUsed:4,
      dailyUsage:[{date:b.variables.month,creditsUsed:2},{date:b.variables.month,creditsUsed:2}]}}})
  }),undefined,'2026-09-01')
  assert.ok(!queries.includes('GitlabStorage'))
  assert.ok(p.observations.every(x=>x.reportedDate==='2026-09-01'))
  assert.ok(p.observations.some(x=>x.metricId==='gitlab.subscription_credits_used'&&x.value==='4'))
  assert.ok(!p.observations.some(x=>x.metricId.endsWith('.daily_subscription_credits_used')))
  const snapshot=await collectGitlabPage(manifest,credentials,now,api())
  assert.deepEqual(snapshot.observations.filter(x=>x.metricId.endsWith('.daily_subscription_credits_used')).map(x=>[x.value,x.reportedDate]),[['0.125','2026-11-01']])
})
test('GitLab inventory verifies pagination links and rejects short/contradictory/duplicate responses and partial HTTP',async()=>{
  const page=Array.from({length:50},(_,i)=>({...root,id:i+1}))
  const good=await listGitlabResources(manifest,credentials,now,api(()=>Response.json(page,{headers:{'x-page':'1','x-next-page':'2','x-total':'51'}})))
  assert.equal(good.nextCursor,'2:50')
  for(const body of [Response.json(page),Response.json([root],{headers:{'x-next-page':'2'}}),Response.json([root,root],{headers:{'x-next-page':''}}),
    Response.json([root],{headers:{link:'<https://other.example/api/v4/namespaces?page=2>; rel="next"'}}),
    Response.json(page,{status:206}),new Response('[{"id":1,"id":2}]',{headers:{'content-type':'application/json'}})]){
    await assert.rejects(listGitlabResources(manifest,credentials,now,api(()=>body)),{code:'invalid_response'})
  }
})
test('GitLab accepts a nullable compatibility hint and rejects malformed native credits without dropping compute',async()=>{
  for(const marker of [undefined,null,true,'false']){
    const p=await collectGitlabPage(manifest,credentials,now,api((op,b)=>op==='GitlabCredits'?Response.json({data:{namespace:scope,
      subscriptionUsage:{enabled:true,isOutdatedClient:marker,startDate:b.variables.month,endDate:b.variables.end,creditsUsed:0,dailyUsage:[]}}}):undefined))
    assert.equal(p.observations.some(o=>o.metricId==='gitlab.subscription_credits_used'&&o.value==='0'),marker==null)
    assert.ok(p.observations.some(o=>o.metricId==='gitlab.closed_month_compute_minutes'))
  }
})
test('GitLab dates one stable daily credit series and keeps the latest available day current',async()=>{
  const p=await collectGitlabPage(manifest,credentials,now,api((op,b)=>op==='GitlabCredits'?Response.json({data:{namespace:scope,
    subscriptionUsage:{enabled:true,startDate:b.variables.month,endDate:b.variables.end,creditsUsed:0.5,dailyUsage:[
      {date:'2026-11-23',creditsUsed:0.375},{date:'2026-11-01',creditsUsed:0.125}]}}}):undefined))
  const points=p.observations.filter(o=>o.metricId==='gitlab.daily_subscription_credits_used')
  assert.deepEqual(points.map(o=>[o.resourceId,o.reportedDate,o.value]),[['namespace/34/credits-day','2026-11-01','0.125'],['namespace/34/credits-day','2026-11-23','0.375']])
  assert.deepEqual(p.refreshResourceMetrics?.find(r=>r.resourceId==='namespace/34/credits-day'),{resourceId:'namespace/34/credits-day',metricIds:['gitlab.daily_subscription_credits_used']})
})
test('GitLab storage preserves provider JSON number bytes exactly and rejects quoted numbers',async()=>{
  const number='9007199254740993',body={data:{namespace:{...scope,additionalPurchasedStorageSize:0,
    rootStorageStatistics:{storageSize:'SIZE'}}}}
  for(const [token,expected] of [[number,number],[JSON.stringify(number),undefined]] as const){
    const p=await collectGitlabPage(manifest,credentials,now,api(op=>op==='GitlabStorage'?
      new Response(JSON.stringify(body).replace('"SIZE"',token),{headers:{'content-type':'application/json'}}):undefined))
    assert.equal(p.observations.find(o=>o.metricId==='gitlab.storage_bytes')?.value,expected)
    assert.ok(p.observations.some(o=>o.metricId==='gitlab.closed_month_compute_minutes'))
  }
})
