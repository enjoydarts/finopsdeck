import assert from 'node:assert/strict'
import test from 'node:test'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'
import {collectProviderHistory,collectProviderPage,findProvider} from '../src/index.ts'
import {railwayProject,railwayReports,railwayService,railwayWorkspace} from '../railway/adapter.ts'

const asOf = '2026-11-30T12:00:00.000Z'
const workspaceId = '86abe6a1-4671-4d24-86a8-c4bddda985b3'
const credentials = {workspaceId,apiKey:'fixture'}
const workspace = {id:workspaceId,customer:{
  billingPeriod:{start:'2026-11-18T05:00:00Z',end:'2026-12-18T05:00:00Z'},
  currentUsage:18.5,usageLimit:{softLimit:0,hardLimit:45},spendCommitment:{minSpendAmountCents:250},isTrialing:true,trialDaysRemaining:0
}}
const agentUsage = {billingPeriodEnd:'2026-12-18T05:00:00Z',totalUsedCents:221,softLimitCents:0,hardLimitCents:0,usageRemaining:0.005}
const service = (value:number,projectId:string,serviceId:string) => ({measurement:'MEMORY_USAGE_GB',value,tags:{projectId,serviceId}})
const servicePage = (usage:unknown[],hasNextPage:boolean,endCursor:string|null) => ({usage,pageInfo:{hasNextPage,endCursor}})
type Reply = (operation:string,after?:string) => unknown
const base: Reply = (operation,after) => {
  switch(operation) {
    case 'WorkspaceUsageContext': return {data:{workspace}}
    case 'WorkspaceUsage': return {data:{workspace,usage:[{measurement:'CPU_USAGE',value:0.25,tags:{projectId:'deleted-project'}}]}}
    case 'AgentUsage': return {data:{workspace,agentUsage}}
    case 'WorkspaceAgentDaily': return {data:{workspace,usage:[{measurement:'AGENT_INPUT_TOKENS',value:12},{measurement:'AGENT_SPEND_USD',value:0.024}]}}
    case 'WorkspaceEstimatedUsage': return {data:{workspace,estimatedUsage:[{measurement:'NETWORK_TX_GB',estimatedValue:1.375,projectId:'deleted-project'}]}}
    case 'WorkspaceServiceUsage': return {data:{workspace,projectServiceUsage:after
      ? servicePage([service(0,'p2','s2')],false,null) : servicePage([service(2.5,'p1','s1')],true,'p1')}}
    default: throw Error('Unexpected operation')
  }
}
function collect(reply:Reply) {
  const calls:string[]=[]
  const result=collectProviderPage('railway',credentials,asOf,undefined,async(url,init)=>{
    assert.equal(String(url),'https://backboard.railway.com/graphql/v2')
    assert.equal(init?.method,'POST')
    const {query,variables,operationName}=JSON.parse(String(init?.body))
    assert.equal(variables.workspaceId,workspaceId)
    assert.match(query,/workspace\(workspaceId: \$workspaceId\)/)
    if(operationName==='WorkspaceServiceUsage') assert.match(query,/first: 50/)
    calls.push(operationName)
    return Response.json(reply(operationName,variables.after))
  })
  return {result,calls}
}
test('Railway preserves active-cycle identity, closed-day detail and provider estimates across complete pages',async()=>{
  const {result,calls}=collect(base)
  const page=await result
  assert.equal(page.error,undefined)
  const get=(key:string)=>page.observations.filter(o=>o.metricId==='railway.'+key)
  assert.equal(calls.length,7)
  assert.deepEqual(get('current_period_resource_cost').map(o=>[o.value,o.currency,o.costEvidence?.billingAccountId,o.coverage,o.periodStart,o.periodEnd]),
    [['18.5','USD',workspaceId,'account','2026-11-18T05:00:00.000Z','2026-12-18T05:00:00.000Z']])
  assert.deepEqual(get('daily_service_memory_gb_minutes').map(o=>[o.value,o.unit,o.resourceId,o.coverage]),[
    ['2.5','gb_minutes','workspace/'+workspaceId+'/project/p1/service/s1','resource'],
    ['0','gb_minutes','workspace/'+workspaceId+'/project/p2/service/s2','resource']
  ])
  assert.deepEqual(get('daily_vcpu_minutes').map(o=>[o.unit,o.value]),[['vcpu_minutes','0.25']])
  assert.deepEqual(get('estimated_egress_gb').map(o=>[o.unit,o.value,o.quality]),[['gigabytes','1.375','estimated']])
  assert.deepEqual(get('daily_agent_spend').map(o=>[o.value,o.currency,o.kind]),[['0.024','USD','gauge']])
  assert.deepEqual(get('daily_agent_input_tokens').map(o=>[o.unit,o.value]),[['tokens','12']])
  assert.equal(get('agent_spend')[0]?.value,'2.21')
  assert.equal(get('agent_remaining_percent')[0]?.value,'0.5')
  assert.equal(get('spend_commitment_minimum')[0]?.value,'2.5')
  assert.equal(get('trial_days_remaining')[0]?.value,'0')
  assert.equal(get('compute_soft_limit').length,0)
})
test('Railway discards the entire service report when a continuation is malformed, repeated, over budget, duplicated or mis-scoped',async()=>{
  for(const mode of ['malformed','repeated','over-budget','duplicate','wrong-workspace','partial']){
    const {result,calls}=collect((operation,after)=>{
      if(operation!=='WorkspaceServiceUsage'||!after) return base(operation,after)
      const body={data:{workspace:mode==='wrong-workspace'?{id:'other'}:workspace,projectServiceUsage:
        mode==='malformed'? servicePage([],true,null) : mode==='repeated'? servicePage([],true,'p1') :
        mode==='over-budget'?servicePage([],true,after+'x'):servicePage([service(3,'p1','s1')],false,null)}}
      return mode==='partial'?{...body,errors:[{message:'Not Authorized'}]}:body
    })
    const page=await result
    assert.ok(page.observations.some(o=>o.metricId==='railway.current_period_resource_cost'))
    assert.ok(!page.observations.some(o=>o.metricId.startsWith('railway.daily_service_')),mode)
    assert.ok(calls.filter(c=>c==='WorkspaceServiceUsage').length<=3)
  }
})
test('Railway rejects unexpected workspaces, partial GraphQL data and ill-typed meters without altering independent reports',async()=>{
  for(const agent of [{...agentUsage,usageRemaining:1.01},{...agentUsage,totalUsedCents:0.01},{...agentUsage,totalUsedCents:'221'}]){
    const {result}=collect((operation,after)=>operation==='AgentUsage'?{data:{workspace,agentUsage:agent}}:base(operation,after))
    const page=await result
    assert.ok(!page.observations.some(o=>o.metricId==='railway.agent_spend'))
    assert.ok(page.observations.some(o=>o.metricId==='railway.current_period_resource_cost'))
  }
  const page=await collect((op,after)=>op==='WorkspaceUsageContext'?{data:{workspace:{...workspace,id:'other'}}}:
    op==='WorkspaceUsage'?{data:{workspace,usage:[]},errors:[{message:'Not Authorized'}]}:base(op,after)).result
  assert.ok(!page.observations.some(o=>o.metricId==='railway.current_period_resource_cost'))
  assert.ok(!page.observations.some(o=>o.metricId==='railway.daily_vcpu_minutes'))
  assert.ok(page.observations.some(o=>o.metricId==='railway.agent_spend'))
})
test('Railway accepts only the six exact queries and sends cursors exclusively for service usage',async()=>{
  const manifest=findProvider('railway')!
  const noRead:typeof fetch=()=>assert.fail('Unexpected network request')
  for(const adapter of [railwayWorkspace,...railwayReports]){
    const graphql=adapter.graphql!
    for(const change of [
      {graphql:{...graphql,query:graphql.query.replace('id','name')}},
      {graphql:{...graphql,query:'query Other { me { name } }'}},
      {graphql:{...graphql,operationName:'Unregistered'}},
      {graphql:{...graphql,variables:[]}},
      {path:'/graphql/v2?cursor=other'},
      {pageParameter:adapter===railwayService ? undefined : 'cursor' as const}
    ]) assert.throws(()=>createProviderHttp(manifest,{...adapter,...change},credentials,noRead,undefined,asOf),{code:'invalid_manifest'})
  }
  for(const invalid of ['',42,'https://foreign.example/page2','p1\n','a'.repeat(129)]){
    const http=createProviderHttp(manifest,railwayService,credentials,noRead,undefined,asOf)
    await assert.rejects(http.get(invalid),{code:'unsupported_cursor'})
  }
  await assert.rejects(createProviderHttp(manifest,railwayProject,credentials,noRead,undefined,asOf).get('p1'),{code:'unsupported_cursor'})
})
test('Railway honors 429 reset and rejects transport-level partial or redirected results',async()=>{
  const manifest=findProvider('railway')!
  for (const [status,code] of [[206,'invalid_response'],[302,'upstream_error'],[403,'unauthorized'],[429,'rate_limited']] as const) {
    const http=createProviderHttp(manifest,railwayWorkspace,credentials,async()=>Response.json({},{
      status,headers:{'x-ratelimit-reset':'1893456000',location:'https://foreign.example/'}
    }),undefined,asOf)
    await assert.rejects(http.get(),{code,...(status===429?{retryAt:1893456000000}:{})})
  }
})
test('Railway reports source-specific permissions, complete empty lists and explicit zeroes',async()=>{
  const {result}=collect((op,after)=>{
    if(op==='AgentUsage') return {data:{workspace,agentUsage},errors:[{message:'Not Authorized',extensions:{code:'INTERNAL_SERVER_ERROR'}}]}
    if(op==='WorkspaceUsage') return {data:{workspace,usage:[]}}
    if(op==='WorkspaceUsageContext') return {data:{workspace:{...workspace,customer:{...workspace.customer,currentUsage:0,isTrialing:false}}}}
    return base(op,after)
  })
  const page=await result
  assert.equal(page.observations.find(p=>p.metricId==='railway.current_period_resource_cost')?.value,'0')
  assert.ok(!page.observations.some(p=>p.metricId==='railway.trial_days_remaining'))
  assert.deepEqual(page.sources?.find(s=>s.id==='railway-agent'),{id:'railway-agent',status:'unavailable',error:'unauthorized'})
  assert.deepEqual(page.sources?.find(s=>s.id==='railway-project-usage'),{id:'railway-project-usage',status:'no_data'})
})
test('Railway excludes days beyond the documented usage history',async()=>{
  const page=await collectProviderHistory('railway',credentials,'2026-06-30',asOf,async()=>assert.fail('Unexpected upstream read'))
  assert.deepEqual(page.observations,[])
})
