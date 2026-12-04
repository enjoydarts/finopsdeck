import assert from 'node:assert/strict'
import { test } from 'node:test'
import {collectProviderHistory,collectProviderPage,discoverConnectionCapabilities,findProviderContract,ProviderError} from '../src/index.ts'

const now = '2026-12-04T10:00:00.000Z'
const standard = {apiKey:'synthetic-standard-bearer',mistralScope:'standard'}
const file = {id:'synthetic-file',object:'file',bytes:null,filename:'do-not-keep.txt',created_at:1760000000,
  purpose:'batch',source:'upload',sample_type:'batch_request'}
const batch = {id:'synthetic-job',object:'batch',status:'SUCCESS',created_at:1760000000,
  endpoint:'/v1/chat/completions',input_files:['synthetic-file'],errors:[],total_requests:7,
  completed_requests:7,succeeded_requests:6,failed_requests:1,outputs:[{private:'drop-this-output'}]}

function upstream(fileResponse:unknown = {data:[file],total:1},batchResponse:unknown = {data:[batch],total:1}) {
  const requests:string[] = []
  const fetcher:typeof fetch = async (raw,init) => {
    const url = new URL(String(raw))
    requests.push(url.pathname)
    assert.equal(url.origin,'https://api.mistral.ai')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'),'Bearer '+standard.apiKey)
    assert.equal(headers.has('x-api-key'),false)
    assert.equal(url.searchParams.get('page'),'0')
    assert.equal(url.searchParams.get('page_size'),'100')
    const chosen = url.pathname === '/v1/files' ? fileResponse : url.pathname === '/v1/batch/jobs' ? batchResponse : null
    if (chosen === null) assert.fail('Unexpected standard Mistral route '+url.pathname)
    return chosen instanceof Response ? chosen : Response.json(chosen)
  }
  return {fetcher,requests}
}

test('standard Mistral collects only connection-visible metadata through the snapshot path',async()=>{
  const {fetcher,requests} = upstream()
  const snapshot = await collectProviderPage('mistral',standard,now,undefined,fetcher,()=>now)
  assert.deepEqual(requests.sort(),['/v1/batch/jobs','/v1/files'])
  const values = Object.fromEntries(snapshot.observations.map(point=>[point.metricId,point.value]))
  assert.equal(values['mistral.standard_visible_files'],'1')
  assert.equal(values['mistral.standard_visible_file_bytes'],undefined)
  assert.equal(values['mistral.standard_batch_succeeded_requests'],'6')
  assert.ok(snapshot.observations.every(point => point.coverage === 'resource' && point.kind === 'gauge' &&
    !point.costEvidence && !point.currency && !point.periodStart && !point.periodEnd))
  assert.doesNotMatch(JSON.stringify(snapshot),/do-not-keep|drop-this-output|synthetic-job|synthetic-standard-bearer/)
  assert.ok(snapshot.refreshMetricIds?.includes('mistral.standard_visible_file_bytes'))
  const capabilities = discoverConnectionCapabilities('mistral',snapshot)
  assert.equal(capabilities.resources,'supported')
  assert.equal(capabilities.usage,'supported')
  for (const key of ['billing','balance','historicalUsage','pricing','quotas','nativeFocus'] as const) {
    assert.equal(capabilities[key],'unsupported')
  }
  const contract = findProviderContract('mistral')!
  assert.equal(contract.metrics.find(point=>point.key==='mistral.standard_visible_files')?.scope,'resource')
})

test('standard Mistral blocks dated collection and exposes independently retained results after a payment response',async()=>{
  const {fetcher,requests} = upstream(new Response(null,{status:402}))
  await assert.rejects(collectProviderHistory('mistral',standard,'2026-12-03',now,fetcher),{code:'unsupported_cursor'})
  assert.deepEqual(requests,[])
  const snapshot = await collectProviderPage('mistral',standard,now,undefined,fetcher)
  assert.equal(snapshot.observations.find(point=>point.metricId==='mistral.standard_visible_batch_jobs')?.value,'1')
  assert.deepEqual(snapshot.sources?.find(source=>source.id==='mistral-standard-files'),
    {id:'mistral-standard-files',status:'unavailable',restriction:'plan_required'})
  assert.ok(!snapshot.refreshMetricIds?.includes('mistral.standard_visible_files'))
})

test('standard Mistral infers a plan or permission restriction only when both underlying sources establish it',async()=>{
  const scenarios = [
    [402,402,'upstream_error','plan_required'],
    [403,403,'unauthorized','permission_required'],
    [402,429,'rate_limited','unknown'],
    [403,500,'upstream_error','unknown']
  ] as const
  for (const [fileStatus,batchStatus,code,state] of scenarios) {
    const {fetcher} = upstream(new Response(null,{status:fileStatus}),new Response(null,{status:batchStatus}))
    await assert.rejects(collectProviderPage('mistral',standard,now,undefined,fetcher),error => {
      assert.ok(error instanceof ProviderError)
      assert.equal(error.code,code)
      assert.equal(error.sources?.length,2)
      const capabilities = discoverConnectionCapabilities('mistral',{observations:[],sources:error.sources})
      assert.equal(capabilities.resources,state)
      assert.equal(capabilities.usage,state)
      if (fileStatus === 402) assert.equal(error.sources?.[0]?.restriction,'plan_required')
      return true
    })
  }
})
