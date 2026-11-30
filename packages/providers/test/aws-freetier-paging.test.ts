import assert from 'node:assert/strict'
import {test} from 'node:test'
import {awsAccountPlanRequest,awsFreeTierOrigin} from '../../plugin-sdk/src/aws-freetier.ts'
import {createProviderHttp} from '../../plugin-sdk/src/http.ts'
import {findProvider} from '../src/public.ts'

const url = new URL(awsFreeTierOrigin + '/')
const credentials = {accessKeyId:'AKIA' + 'A'.repeat(16),secretAccessKey:'s'.repeat(40)}
const now = new Date('2026-11-30T13:00:00.000Z')
const opaque = ' page+/%="\\\n'

test('AWS signs the next page token in the GetFreeTierUsage body',async () => {
  const first = await awsAccountPlanRequest(url,credentials,now,'GetFreeTierUsage')
  const next = await awsAccountPlanRequest(url,credentials,now,'GetFreeTierUsage',opaque)
  assert.deepEqual(JSON.parse(String(first.body)),{maxResults:1000})
  assert.deepEqual(JSON.parse(String(next.body)),{maxResults:1000,nextToken:opaque})
  assert.notEqual(new Headers(next.headers).get('authorization'),new Headers(first.headers).get('authorization'))
  assert.equal(new Headers(next.headers).get('x-amz-target'),'AWSFreeTierService.GetFreeTierUsage')
})

test('AWS passes the token only to the bound usage POST and rejects invalid tokens',async () => {
  const manifest = findProvider('aws')!
  let requests = 0
  const http = createProviderHttp(manifest,{auth:'aws-freetier',path:'/',responseFormat:'aws-json',
    awsOperation:'GetFreeTierUsage',awsNextToken:opaque},credentials,async (input,init) => {
    requests++
    assert.equal(String(input),url.href)
    assert.equal(init?.method,'POST')
    assert.deepEqual(JSON.parse(String(init.body)),{maxResults:1000,nextToken:opaque})
    return new Response('{"freeTierUsages":[]}',{headers:{'content-type':'application/x-amz-json-1.0'}})
  })
  assert.deepEqual(await http.get(),{freeTierUsages:[]})
  assert.equal(requests,1)
  for (const invalid of ['', 'x'.repeat(8193)]) {
    await assert.rejects(awsAccountPlanRequest(url,credentials,now,'GetFreeTierUsage',invalid),{code:'unsupported_cursor'})
  }
  await assert.rejects(awsAccountPlanRequest(url,credentials,now,'GetAccountPlanState',opaque),{code:'invalid_manifest'})
})

test('AWS JSON 1.0 throttling preserves Retry-After in both typed error forms',async () => {
  const retry = 'Sat, 01 Dec 2029 00:00:00 GMT'
  for (const errorInHeader of [false,true]) {
    const http = createProviderHttp(findProvider('aws')!,{auth:'aws-freetier',path:'/',responseFormat:'aws-json'},
      credentials,async () => new Response('{"__type":"ThrottlingException"}',{status:400,headers:{
        'content-type':'application/x-amz-json-1.0','retry-after':retry,
        ...(errorInHeader ? {'x-amzn-errortype':'ThrottlingException'} : {})
      }}))
    await assert.rejects(http.get(),{code:'rate_limited',retryAt:Date.parse(retry)})
  }
})

test('partial HTTP success cannot masquerade as an empty complete AWS or Datadog report',async () => {
  const usage = createProviderHttp(findProvider('aws')!,{auth:'aws-freetier',path:'/',responseFormat:'aws-json',
    awsOperation:'GetFreeTierUsage'},credentials,async () => new Response('{"freeTierUsages":[]}',
    {status:206,headers:{'content-type':'application/x-amz-json-1.0'}}))
  const datadog = createProviderHttp(findProvider('datadog')!,{auth:'datadog',path:'/api/v2/usage/historical_cost'},
    {apiKey:'fixture',site:'datadoghq.eu',billingCurrency:'EUR'},async () => Response.json({data:[]},{status:206}))
  for (const response of [usage,datadog]) await assert.rejects(response.get(),{code:'invalid_response'})
})
