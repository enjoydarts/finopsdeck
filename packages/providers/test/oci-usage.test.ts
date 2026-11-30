import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { test } from 'node:test'
import { createProviderHttp, JsonNumber, object, validateCredentials, type Endpoint, type Manifest } from '../../plugin-sdk/src/index.ts'

const { publicKey, privateKey } = generateKeyPairSync('rsa', {modulusLength:2048})
const credentials = {
  tenancyOcid:'ocid1.tenancy.oc1..' + 'a'.repeat(60),
  userOcid:'ocid1.user.oc1..' + 'b'.repeat(60),
  region:'ap-tokyo-1',
  fingerprint:Array(16).fill('ac').join(':'),
  privateKey:privateKey.export({type:'pkcs8',format:'pem'}).toString()
}
const origin = 'https://usageapi.ap-tokyo-1.oci.oraclecloud.com'
const manifest: Manifest = {
  id:'oci',name:'OCI',version:'1.0.0',sdkVersion:'1',category:'cloud',docsUrl:'https://docs.oracle.com/',
  verification:'fixture_tested',synthetic:false,capabilities:['cost'],allowedOrigins:[origin],
  fields:Object.keys(credentials).map(id => ({id,labelKey:id,kind:id === 'privateKey' ? 'secret' : 'text',required:true})),
  connections:[],jobs:[{id:'snapshot',intervalSeconds:86400,minIntervalSeconds:1,maxRequests:4,capabilities:['cost']}],
  metrics:[]
}
const endpoint: Endpoint = {path:'/20200107/usage',auth:'oci-usage',history:'day'}
const asOf = '2024-03-01T08:34:23.000Z'
const periodStart = '2024-02-29T00:00:00.000Z'
const periodEnd = '2024-03-01T00:00:00.000Z'
const groups = ['service','resourceId','currency']
const row = {timeUsageStarted:periodStart,timeUsageEnded:periodEnd,service:'Compute',resourceId:'instance-1',currency:'USD',computedAmount:1}
function page(rows: unknown[], next?: string) {
  const headers = new Headers({'content-type':'application/json'})
  if (next !== undefined) headers.set('opc-next-page',next)
  return new Response(JSON.stringify({items:rows,groupBy:groups}),{headers})
}

test('OCI signs each fixed daily COST page with the selected regional host, live clock, exact bytes and unencrypted PEM', async () => {
  for (const keyType of ['pkcs8','pkcs1'] as const) {
    const pem = privateKey.export({type:keyType,format:'pem'}).toString().replaceAll('\n','\r\n') + 'OCI_API_KEY\r\n'
    const calls: Request[] = []
    const http = createProviderHttp(manifest,endpoint,{...credentials,privateKey:pem},async (input,init) => {
      calls.push(new Request(input,init))
      return calls.length === 1 ? page([row],'a+/=') : page([{...row,service:'Storage'}])
    },undefined,asOf)
    const report = object(await http.get())
    assert.equal((report.items as unknown[]).length,2)
    assert.equal(calls.length,2)
    for (const [index,request] of calls.entries()) {
      assert.equal(request.method,'POST')
      assert.equal(request.redirect,'manual')
      const url = new URL(request.url)
      assert.equal(url.origin,origin)
      assert.equal(url.pathname,'/20200107/usage')
      assert.equal(url.searchParams.get('limit'),'50')
      assert.equal(url.searchParams.get('page'),index ? 'a+/=' : null)
      const body = await request.text()
      assert.deepEqual(JSON.parse(body),{tenantId:credentials.tenancyOcid,timeUsageStarted:periodStart,timeUsageEnded:periodEnd,
        granularity:'DAILY',queryType:'COST',groupBy:groups})
      const headers = request.headers
      assert.ok(Math.abs(Date.parse(headers.get('x-date')!) - Date.now()) < 10_000)
      assert.equal(headers.get('content-length'),String(Buffer.byteLength(body)))
      assert.equal(headers.get('content-type'),'application/json')
      assert.equal(headers.get('x-content-sha256'),createHash('sha256').update(body).digest('base64'))
      const auth = headers.get('authorization')!
      assert.match(auth,/^Signature version="1"/)
      assert.ok(auth.includes('keyId="' + [credentials.tenancyOcid,credentials.userOcid,credentials.fingerprint].join('/') + '"'))
      assert.ok(auth.includes('algorithm="rsa-sha256"'))
      const names = /headers="([^"]+)"/.exec(auth)![1]!.split(' ')
      assert.deepEqual(names.toSorted(),['(request-target)','content-length','content-type','host','x-content-sha256','x-date'])
      const signed = names.map(name => name + ': ' + (name === '(request-target)' ? 'post ' + url.pathname + url.search :
        name === 'host' ? url.host : headers.get(name))).join('\n')
      assert.equal(verify('sha256',Buffer.from(signed),publicKey,Buffer.from(/signature="([^"]+)"/.exec(auth)![1]!,'base64')),true)
    }
  }
})

test('OCI rejects wrong realms, malformed credentials and unreviewed destinations before contacting a host', async () => {
  const network = async () => { assert.fail('unexpected network request') }
  for (const overrides of [
    {region:'ap-tokyo-1.example.org'}, {region:'eu-jovanovac-1'}, {region:'ap-nowhere-1'},
    {tenancyOcid:'ocid1.tenancy.oc3..abc'}, {userOcid:'ocid1.tenancy.oc1..abc'}, {fingerprint:'00:22'},
    {privateKey:'-----BEGIN ENCRYPTED PRIVATE KEY-----\nAA==\n-----END ENCRYPTED PRIVATE KEY-----'},
    {privateKey:'bad'}, {privateKey:credentials.privateKey + 'unexpected trailer'}
  ]) assert.throws(() => validateCredentials(manifest,{...credentials,...overrides}),{code:'invalid_credentials'})
  await assert.rejects(async () => createProviderHttp(manifest,endpoint,{...credentials,
    privateKey:'-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----'},network,undefined,asOf).get(),{code:'invalid_credentials'})
  for (const overrides of [{origin:'https://external.test'}, {path:'/20200107/queries'}, {path:'/20200107/usage?page=other'},
    {json:() => ({})}]) await assert.rejects(async () => createProviderHttp(manifest,{...endpoint,...overrides},credentials,network,undefined,asOf).get(),{code:'invalid_manifest'})
})

test('OCI publishes no rows from a truncated, inconsistent or looping report', async () => {
  for (const responses of [
    [page([row],'repeated'),page([row],'repeated')],
    [page([row],'1'),page([row],'2'),page([row],'3'),page([row],'4')],
    [page([row],'next'),new Response(null,{status:307,headers:{location:'https://elsewhere.test/'}})],
    [page([row],'next'),Response.json({items:[row],groupBy:['currency']})],
    [Response.json({items:[row],nextPageToken:'unhandled'})]
  ]) {
    const http = createProviderHttp(manifest,endpoint,credentials,async () => responses.shift()!,undefined,asOf)
    await assert.rejects(http.get(),{name:'ProviderError'})
  }
})

test('OCI preserves native decimals and groups accounts, services and real resources independently in each currency', async () => {
  const {ociUsageAdapter} = await import('../oci/adapter.ts')
  const data = [
    row,{...row,service:'Block / Storage',computedAmount:-2},
    {...row,service:'Block / Storage',resourceId:null,computedAmount:3},
    {...row,currency:'JPY',computedAmount:0}
  ]
  const source = JSON.stringify({items:data}).replace('"computedAmount":1','"computedAmount":1.00000000000000002')
  const http = createProviderHttp(manifest,endpoint,credentials,async () => new Response(source,{headers:{'content-type':'application/json'}}),undefined,asOf)
  const points = ociUsageAdapter.decode(object(await http.get()),{manifest,asOf,resourceId:'account',tenancyOcid:credentials.tenancyOcid})
  const values = points.map(([key,value,d]) => [key,d?.resourceId,d?.currency,value]).sort()
  assert.deepEqual(values,[
    ['daily_cost','account','USD','2.00000000000000002'], ['daily_cost','account','JPY','0'],
    ['daily_service_cost','service/Compute','USD','1.00000000000000002'],
    ['daily_service_cost','service/Compute','JPY','0'],['daily_service_cost','service/Block%20%2F%20Storage','USD','1'],
    ['daily_resource_cost','resource/instance-1','USD','-0.99999999999999998'],['daily_resource_cost','resource/instance-1','JPY','0']
  ].sort())
  for (const [, , detail] of points) {
    assert.equal(detail?.periodStart,periodStart)
    assert.equal(detail?.periodEnd,periodEnd)
    assert.equal(detail?.costEvidence?.billingAccountId,credentials.tenancyOcid)
    assert.equal(detail?.costEvidence?.billedCost,undefined)
  }
  assert.equal(points.find(([id,,detail]) => id === 'daily_resource_cost' && detail?.currency === 'USD')?.[2]?.costEvidence?.serviceName,undefined)
  assert.equal(points.find(([id,,detail]) => id === 'daily_resource_cost' && detail?.currency === 'JPY')?.[2]?.costEvidence?.serviceName,'Compute')
})

test('OCI requires exact daily windows and actual cost evidence, and treats an empty report as no data', async () => {
  const {ociUsageAdapter} = await import('../oci/adapter.ts')
  const ctx = {manifest,asOf,resourceId:'account',tenancyOcid:credentials.tenancyOcid}
  assert.deepEqual(ociUsageAdapter.decode({items:[]},ctx),[])
  for (const overrides of [{currency:null},{currency:'QQQ'},{computedAmount:null},{isForecast:true},
    {timeUsageStarted:periodEnd},{timeUsageEnded:null},{timeUsageEnded:'2024-03-01T00:00:00.000001Z'},
    {tenantId:'ocid1.tenancy.oc1..elsewhere'},{service:{name:'Compute'}},{resourceId:['instance']}]) {
    const payload = {items:[{...row,computedAmount:new JsonNumber('1'),...overrides}]}
    assert.throws(() => ociUsageAdapter.decode(payload,ctx),{code:'invalid_response'})
  }
  const duplicate = {...row,computedAmount:new JsonNumber('3')}
  assert.throws(() => ociUsageAdapter.decode({items:[duplicate,duplicate]},ctx),{code:'invalid_response'})
})

test('OCI snapshots allow the 48-hour reporting delay and backfill reads the requested day', async () => {
  const {collectProviderHistory,collectProviderPage} = await import('../src/index.ts')
  const snapshotTime = '2024-03-03T08:34:23.000Z'
  const observedAt = '2024-03-04T12:00:00.000Z'
  const expectedRows = [row,{...row,resourceId:null,computedAmount:0}]
  const capture: typeof fetch = async (_,init) => {
    const body = JSON.parse(String(init?.body))
    assert.equal(body.timeUsageStarted,periodStart)
    assert.equal(body.timeUsageEnded,periodEnd)
    return page(expectedRows)
  }
  const snapshot = await collectProviderPage('oci',credentials,snapshotTime,undefined,capture)
  const history = await collectProviderHistory('oci',credentials,'2024-02-29',observedAt,capture)
  assert.equal(snapshot.observations.length,3)
  assert.equal(history.resources,undefined)
  assert.deepEqual(history.observations,snapshot.observations.map(point => ({...point,observedAt})))
  for (const point of snapshot.observations) {
    assert.equal(point.observedAt,snapshotTime)
    assert.equal(point.periodStart,periodStart)
    assert.equal(point.periodEnd,periodEnd)
    assert.equal(point.costEvidence?.billingAccountId,credentials.tenancyOcid)
  }
  assert.deepEqual((await collectProviderPage('oci',credentials,snapshotTime,undefined,async () => page([]))).observations,[])
  assert.deepEqual((await collectProviderHistory('oci',credentials,'2024-02-29',observedAt,async () => page([]))).observations,[])
})

test('the public OCI plugin receives its tenancy evidence from the bound transport', async () => {
  const {findPlugin} = await import('../src/index.ts')
  const plugin = findPlugin('oci')!
  const bound = createProviderHttp(plugin.manifest,endpoint,credentials,async () => page([{...row,tenantId:credentials.tenancyOcid}]),undefined,asOf)
  const ctx = {now:asOf,resourceId:'account',http:bound}
  assert.deepEqual(await plugin.validate(ctx),{ok:true})
  const collected = await plugin.collect(ctx,'snapshot')
  assert.equal(collected.observations[0]?.costEvidence?.billingAccountId,credentials.tenancyOcid)
  const empty = createProviderHttp(plugin.manifest,endpoint,credentials,async () => page([]),undefined,asOf)
  assert.deepEqual(await plugin.validate({...ctx,http:empty}),{ok:true})
})

test('OCI rejects a partial HTTP response without publishing its rows', async () => {
  const partial = new Response(JSON.stringify({items:[row]}),{status:206,headers:{'content-type':'application/json'}})
  const http = createProviderHttp(manifest,endpoint,credentials,async () => partial,undefined,asOf)
  await assert.rejects(http.get(),{code:'invalid_response'})
})

const snapshotTime = '2024-03-03T08:34:23.000Z'
const summaryRow = {timeUsageStarted:periodStart,timeUsageEnded:periodEnd,currency:'USD',computedAmount:16.25}

function oversizedDetail(summary: () => Response) {
  let requests = 0
  const fetcher: typeof fetch = async (input,init) => {
    const body = JSON.parse(String(init?.body))
    const url = new URL(String(input))
    assert.equal(url.origin,origin)
    assert.equal(url.pathname,'/20200107/usage')
    assert.deepEqual([body.tenantId,body.timeUsageStarted,body.timeUsageEnded,body.queryType,body.granularity],
      [credentials.tenancyOcid,periodStart,periodEnd,'COST','DAILY'])
    requests++
    if (requests <= 8) {
      assert.deepEqual(body.groupBy,groups)
      assert.equal(url.searchParams.get('page'),requests === 1 ? null : 'page-' + requests)
      return page(Array.from({length:50},(_,i) => ({...row,resourceId:'resource-' + (requests * 50 + i)})),'page-' + (requests + 1))
    }
    assert.equal(requests,9)
    assert.deepEqual(body.groupBy,['currency'])
    assert.equal(url.searchParams.get('page'),null)
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('x-content-sha256'),createHash('sha256').update(String(init?.body)).digest('base64'))
    const auth = headers.get('authorization')!
    const names = /headers="([^"]+)"/.exec(auth)![1]!.split(' ')
    const signed = names.map(name => name + ': ' + (name === '(request-target)' ? 'post ' + url.pathname + url.search : headers.get(name))).join('\n')
    assert.ok(verify('sha256',Buffer.from(signed),publicKey,Buffer.from(/signature="([^"]+)"/.exec(auth)![1]!,'base64')))
    return summary()
  }
  return {fetcher,count:() => requests}
}

test('OCI snapshot and history retain only the independent currency totals when detail needs a ninth page', async () => {
  const {collectProviderPage,collectProviderHistory} = await import('../src/index.ts')
  const historyTime = '2024-03-12T10:00:00.000Z'
  for (const historical of [false,true]) {
    const source = oversizedDetail(() => Response.json({items:[summaryRow,{...summaryRow,currency:'JPY',computedAmount:0}],groupBy:['currency']}))
    const result = historical
      ? await collectProviderHistory('oci',credentials,'2024-02-29',historyTime,source.fetcher)
      : await collectProviderPage('oci',credentials,snapshotTime,undefined,source.fetcher)
    assert.equal(source.count(),9)
    assert.equal(result.error,'response_too_large')
    assert.equal(result.resources,undefined)
    assert.deepEqual(result.refreshMetricIds,['oci.daily_cost'])
    assert.deepEqual(result.observations.map(p => [p.metricId,p.resourceId,p.currency,p.value,p.completeness,p.observedAt,p.periodStart,p.periodEnd]),
      ['USD','JPY'].map((currency,i) => ['oci.daily_cost','account',currency,i ? '0' : '16.25','complete',
        historical ? historyTime : snapshotTime,periodStart,periodEnd]))
  }
})

test('OCI rejects an incomplete fallback or a purported currency aggregate with detail rows', async () => {
  const {collectProviderPage} = await import('../src/index.ts')
  for (const [reply,code] of [
    [() => Response.json({items:[summaryRow],groupBy:['currency']},{headers:{'opc-next-page':'next'}}),'response_too_large'],
    [() => Response.json({items:[summaryRow,summaryRow],groupBy:['currency']}),'invalid_response'],
    [() => Response.json({items:[row]}),'invalid_response'],
    [() => Response.json({items:[summaryRow],groupBy:groups}),'invalid_response'],
    [() => new Response(null,{status:429}),'rate_limited']
  ] as const) {
    const source = oversizedDetail(reply)
    await assert.rejects(collectProviderPage('oci',credentials,snapshotTime,undefined,source.fetcher),{code})
    assert.equal(source.count(),9)
  }
})
