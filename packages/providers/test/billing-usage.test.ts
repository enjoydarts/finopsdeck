import {algoliaSupplementalSelector} from '../../plugin-sdk/src/algolia-reads.ts'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { collectProvider } from '../src/index.ts'

const asOf = '2026-11-30T15:00:00.000Z'
const apiKey = 'fixture-api-key'
const workspaceId = '86abe6a1-4671-4d24-86a8-c4bddda985b3'
const applicationId = 'FIXTUREAPP'
const keyId = 'fixture-public-key'
const organization = 'fixture-org'
const bucket = Date.parse('2026-11-29T00:00:00.000Z')
const fixtures = [
  {id:'railway',credentials:{apiKey,workspaceId},method:'POST',
    url:'https://backboard.railway.com/graphql/v2',headers:{authorization:'Bearer ' + apiKey},
    resourceId:'workspace/' + workspaceId,coverage:'account',
    metrics:[['current_period_resource_cost','18.1234567890123456789','money','cost','USD','2026-11-17T00:00:00.000Z','2026-12-17T00:00:00.000Z'],
      ['compute_hard_limit','50','money','limit','USD','2026-11-17T00:00:00.000Z','2026-12-17T00:00:00.000Z']]},
  {id:'algolia',credentials:{apiKey,applicationId},method:'GET',
    url:'https://usage.algolia.com/1/usage/total_search_requests,data_size,records,file_size,total_search_operations,total_recommend_requests,querysuggestions_total_search_requests,querysuggestions_total_search_operations,total_acl_operations,total_indexing_operations,total_records_operations,total_synonym_operations,total_rules_operations,total_write_operations,total_read_operations,total_operations?granularity=daily&startDate=2026-11-29T00%3A00%3A00.000Z&endDate=2026-11-29T23%3A59%3A59.999Z',
    headers:{'x-algolia-api-key':apiKey,'x-algolia-application-id':applicationId},
    resourceId:'application/' + applicationId,coverage:'resource',
    metrics:[['daily_search_requests','120','requests','period_total',undefined,'2026-11-29T00:00:00.000Z','2026-11-30T00:00:00.000Z'],
      ['daily_index_data_size','8192','bytes','gauge',undefined,'2026-11-29T00:00:00.000Z','2026-11-30T00:00:00.000Z']]},
  {id:'mailjet',credentials:{apiKey,keyId},method:'GET',
    url:'https://api.mailjet.com/v3/REST/statcounters?CounterSource=ApiKey&CounterTiming=Message&CounterResolution=Lifetime&Limit=2',
    headers:{authorization:'Basic ' + btoa(keyId + ':' + apiKey)},
    resourceId:'api-key/320046',coverage:'resource',
    metrics:[['lifetime_messages_sent','123456','emails','counter',undefined,undefined,undefined]]},
  {id:'grafana',credentials:{apiKey,organization},method:'GET',
    url:'https://grafana.com/api/orgs/fixture-org/billed-usage?month=10&year=2026',headers:{authorization:'Bearer ' + apiKey},
    resourceId:'organization/' + organization,coverage:'account',
    metrics:[['previous_month_logs_charge','100.5','money','cost','USD','2026-10-01T00:00:00.000Z','2026-11-01T00:00:00.000Z'],
      ['previous_month_metrics_charge','778.41','money','cost','USD','2026-10-01T00:00:00.000Z','2026-11-01T00:00:00.000Z']]}
] as const

async function fixture(id: string) {
  return await readFile(new URL('./fixtures/' + id + '.json', import.meta.url),'utf8')
}

for (const example of fixtures) {
  test(example.id + ' reads the documented billing or usage data from one fixed origin', async () => {
    const body = await fixture(example.id)
    let reads = 0
    const algoliaUrls = new Set<string>()
    const result = await collectProvider(example.id,example.credentials,asOf,async (url,init) => {
      reads++
      if (example.id === 'railway' && JSON.parse(String(init?.body)).operationName !== 'WorkspaceUsageContext') return new Response(null,{status:403})
      if (example.id === 'mailjet' && String(url)!==example.url) return new Response(null,{status:403})
      if(example.id==='algolia'){
        const supplemental='https://usage.algolia.com/1/usage/'+algoliaSupplementalSelector+new URL(example.url).search
        assert.ok(String(url)===example.url||String(url)===supplemental)
        assert.ok(!algoliaUrls.has(String(url)))
        algoliaUrls.add(String(url))
      }else assert.equal(String(url),example.url)
      assert.equal(init?.method,example.method)
      assert.equal(init?.redirect,'manual')
      assert.equal(init?.credentials,'omit')
      const headers = new Headers(init?.headers)
      for (const [name,value] of Object.entries(example.headers)) assert.equal(headers.get(name),value)
      if (example.id === 'railway') {
        const operation = JSON.parse(String(init?.body))
        assert.equal(headers.get('content-type'),'application/json')
        assert.equal(operation.operationName,'WorkspaceUsageContext')
        assert.match(operation.query,/^query WorkspaceUsageContext\(\$workspaceId: String!\)/)
        assert.deepEqual(operation.variables,{workspaceId})
        assert.doesNotMatch(operation.query,/\bmutation\b|fixture-api-key/)
      } else assert.equal(init?.body,undefined)
      if(example.id==='algolia'&&String(url)!==example.url)return Response.json({})
      return new Response(body,{headers:{'Content-Type':'application/json'}})
    })
    const expectedReads = {railway:6,mailjet:8,algolia:2,grafana:1}
    assert.equal(reads,expectedReads[example.id])
    assert.deepEqual(result.map(row => [row.metricId,row.value,row.unit,row.kind,row.currency,row.periodStart,row.periodEnd]),
      example.metrics.map(([id,...values]) => [example.id + '.' + id,...values]))
    for (const row of result) {
      assert.equal(row.resourceId,example.resourceId)
      assert.equal(row.coverage,example.coverage)
    }
  })
}

test('missing, duplicate and out-of-window results do not become usage or cost', async () => {
  const railway = JSON.parse(await fixture('railway'))
  const grafana = JSON.parse(await fixture('grafana'))
  const sample = {t:bucket,v:0}
  const invalid = [
    [fixtures[0],{...railway,errors:[{message:'fixture-auth-secret'}]}],
    [fixtures[0],{data:{workspace:{...railway.data.workspace,id:'different-workspace'}}}],
    [fixtures[0],{data:{workspace:{...railway.data.workspace,customer:{currentUsage:0,billingPeriod:{
      start:'2026-09-17T00:00:00Z',end:'2026-10-17T00:00:00Z'
    }}}}}],
    [fixtures[1],{total_search_requests:[{...sample,t:bucket + 86_400_000}]}],
    [fixtures[1],{total_search_requests:[sample,sample]}],
    [fixtures[2],{Count:1,Data:[],Total:0}],
    [fixtures[2],{Count:1,Data:[{Timeslice:'123456',MessageSentCount:0}],Total:1}],
    [fixtures[3],{items:[{...grafana.items[0],periodEnd:'2026-10-29T23:59:59Z'}]}],
    [fixtures[3],{items:[grafana.items[0],grafana.items[0]]}]
  ] as const
  for (const [example,body] of invalid) {
    await assert.rejects(collectProvider(example.id,example.credentials,asOf,async () => Response.json(body)),
      {code:'invalid_response'})
  }
  const [search] = await collectProvider('algolia',fixtures[1].credentials,asOf,async () => Response.json({total_search_requests:[sample]}))
  assert.equal(search?.value,'0')
  const [usage] = await collectProvider('railway',fixtures[0].credentials,asOf,async () => {
    railway.data.workspace.customer.usageLimit.hardLimit = 0
    return Response.json(railway)
  })
  assert.equal(usage?.metricId,'railway.current_period_resource_cost')
  await assert.rejects(collectProvider('railway',{apiKey,workspaceId:'invalid'},asOf,async () => assert.fail('Unexpected upstream read')),
    {code:'invalid_credentials'})
  await assert.rejects(collectProvider('algolia',{apiKey,applicationId:'bad/app'},asOf,async () => assert.fail('Unexpected upstream read')),
    {code:'invalid_credentials'})
})
