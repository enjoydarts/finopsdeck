import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createProviderHttp, parseLosslessJson, type Manifest} from '../../plugin-sdk/src/index.ts'
import {cloudflareR2Bandwidth, cloudflareR2BandwidthEndpoint} from '../cloudflare/r2-bandwidth.ts'
import {findProvider} from '../src/index.ts'

const accountId = 'a'.repeat(32)
const asOf = '2026-12-01T00:00:00.000Z'
const periodStart = '2026-11-30T00:00:00.000Z'
const periodEnd = asOf
const upload = 'cloudflare.r2_bandwidth_analytics_upload_bytes'
const download = 'cloudflare.r2_bandwidth_analytics_download_bytes'
const limit = 'cloudflare.r2_bandwidth_analytics_limit_bytes_per_second'
const manifest: Manifest = {...findProvider('cloudflare')!,metrics:[
  {id:upload,kind:'period_total',unit:'bytes'},
  {id:download,kind:'period_total',unit:'bytes'},
  {id:limit,kind:'gauge',unit:'bytes_per_second'}
]}
const ctx = {manifest,asOf,resourceId:'account'}
const invalid = {name:'ProviderError',code:'invalid_response'}

function response(bandwidth: unknown, accountTag: unknown = accountId) {
  return {data:{viewer:{accounts:[{accountTag,bandwidth}]}}}
}

function decode(bandwidth: unknown) {
  return cloudflareR2Bandwidth(parseLosslessJson(JSON.stringify(response(bandwidth))),accountId,ctx)
}

test('R2 reads one account-wide aggregate for the previous full UTC day', async () => {
  let calls = 0
  const http = createProviderHttp(manifest,cloudflareR2BandwidthEndpoint,{accountId,apiKey:'fixture'},async (input,init) => {
    calls++
    assert.equal(String(input),'https://api.cloudflare.com/client/v4/graphql')
    assert.equal(init?.method,'POST')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture')
    const {operationName,query,variables} = JSON.parse(init?.body as string)
    assert.equal(operationName,'R2Bandwidth')
    assert.deepEqual(variables,{accountId,timeFrom:periodStart,timeTo:periodEnd})
    assert.match(query,/accounts\(filter: \{accountTag: \$accountId\}\)\s*\{\s*accountTag/)
    assert.match(query,/bandwidth: r2BandwidthUsageAdaptiveGroups\(\s*limit: 1,\s*filter: \{datetime_geq: \$timeFrom, datetime_lt: \$timeTo\}/)
    assert.match(query,/sum\s*\{\s*bytesUpload\s+bytesDownload\s*\}/)
    assert.match(query,/max\s*\{\s*bandwidthLimitBitsPerSecond\s*\}/)
    assert.doesNotMatch(query,/dimensions|bucketName|r2OperationsAdaptiveGroups/)
    return new Response(`{"data":{"viewer":{"accounts":[{"accountTag":"${accountId.toUpperCase()}","bandwidth":[{
      "sum":{"bytesUpload":18446744073709551615,"bytesDownload":0},
      "max":{"bandwidthLimitBitsPerSecond":9007199254740993}
    }]}]}}}`,{headers:{'content-type':'application/json'}})
  },undefined,asOf)

  const points = cloudflareR2Bandwidth(await http.get(),accountId,ctx)
  assert.equal(calls,1)
  assert.deepEqual(points.map(({metricId,value,kind,unit}) => [metricId,value,kind,unit]),[
    [upload,'18446744073709551615','period_total','bytes'],
    [download,'0','period_total','bytes'],
    [limit,'1125899906842624.125','gauge','bytes_per_second']
  ])
  for (const point of points) {
    assert.deepEqual([point.observedAt,point.periodStart,point.periodEnd,point.reportedDate],
      [asOf,periodStart,periodEnd,'2026-11-30'])
    assert.deepEqual([point.source,point.resourceId,point.coverage,point.quality,point.completeness],
      ['api','account','account','estimated','partial'])
    assert.equal(point.quotaLimitKind,undefined)
    assert.equal(point.costEvidence,undefined)
  }
})

test('R2 omits absent transfer metrics and preserves explicit zero rates', () => {
  assert.deepEqual(decode([]),[])
  assert.deepEqual(decode([{sum:{bytesUpload:null,bytesDownload:null},max:{bandwidthLimitBitsPerSecond:null}}]),[])
  assert.deepEqual(decode([{sum:{bytesUpload:0}}]).map(({metricId,value}) => [metricId,value]),[[upload,'0']])
  assert.deepEqual(decode([{sum:{bytesUpload:null},max:{bandwidthLimitBitsPerSecond:0}}])
    .map(({metricId,value}) => [metricId,value]),[[limit,'0']])
  assert.deepEqual(decode([{sum:null,max:{bandwidthLimitBitsPerSecond:1}}])
    .map(({metricId,value}) => [metricId,value]),[[limit,'0.125']])
})

test('R2 rejects GraphQL errors, invalid accounts and malformed or ambiguous aggregates', () => {
  const row = {sum:{bytesUpload:1}}
  for (const value of [
    {...response([row]),errors:[{message:'field unavailable'}]},
    {...response([row]),errors:{}},
    {data:null},
    {data:{viewer:{accounts:[]}}},
    {data:{viewer:{accounts:[{accountTag:accountId,bandwidth:[]},{accountTag:accountId,bandwidth:[]}]}}},
    response([], 'b'.repeat(32)),
    response([], null),
    response(undefined),
    response(null),
    response({}),
    response([row,row]),
    response([null]),
    response([{}]),
    response([{sum:[]}]),
    response([{...row,max:{bandwidthLimitBitsPerSecond:0.1}}]),
    response([{sum:{bytesDownload:'4'}}]),
    response([{sum:{bytesDownload:-1}}])
  ]) {
    assert.throws(() => cloudflareR2Bandwidth(parseLosslessJson(JSON.stringify(value)),accountId,ctx),invalid)
  }
  const overflow = JSON.stringify(response([{sum:{bytesDownload:'overflow'}}])).replace('"overflow"','18446744073709551616')
  assert.throws(() => cloudflareR2Bandwidth(parseLosslessJson(overflow),accountId,ctx),invalid)
})
