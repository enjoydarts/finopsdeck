import assert from 'node:assert/strict'
import {test} from 'node:test'
import {findProvider} from '../src/index.ts'
import {readGitHubRepositoryUsage} from '../github/repository-usage.ts'

const manifest = findProvider('github')!
const credentials = {organization:'example-org',apiKey:'fixture-installation-token'}
const date = '2026-03-04'
const item = {date,product:'Actions',sku:'Actions Linux',quantity:100,unitType:'minutes',
  pricePerUnit:0.008,grossAmount:0.8,discountAmount:0,netAmount:0.8,organizationName:'Example-Org'}
const read = (response:Response) => readGitHubRepositoryUsage(manifest,credentials,date,async () => response)
const rawJson = (body:string) => new Response(body,{headers:{'content-type':'application/json'}})

test('the fixed organization report groups every dated row, retaining adjustments and unattributed usage', async () => {
  const usageItems = [
    {...item,repositoryName:'Example-Org/service'}, {...item,repositoryName:'Example-Org/service'},
    {...item,repositoryName:'Example-Org/service',netAmount:-0.7}, item, {...item,repositoryName:' ',netAmount:-1},
    {...item,repositoryName:'infra',netAmount:-1}
  ]
  let calls = 0
  const report = await readGitHubRepositoryUsage(manifest,credentials,date,async (input,init) => {
    calls++
    const url = new URL(String(input))
    assert.equal(url.origin + url.pathname,'https://api.github.com/organizations/example-org/settings/billing/usage')
    assert.deepEqual([...url.searchParams],[['year','2026'],['month','3'],['day','4']])
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'),'Bearer fixture-installation-token')
    assert.equal(headers.get('accept'),'application/vnd.github+json')
    assert.equal(headers.get('x-github-api-version'),'2026-03-10')
    return Response.json({usageItems})
  })
  assert.equal(calls,1)
  assert.deepEqual(report,{total:'-0.3',unattributed:'-0.2',repositories:[
    {repository:'infra',amount:'-1'},{repository:'Example-Org/service',amount:'0.9'}
  ],other:null,rows:6})
})

test('an empty day is unavailable and an explicit numeric zero is evidence', async () => {
  assert.equal(await read(Response.json({usageItems:[]})),null)
  assert.deepEqual(await read(Response.json({usageItems:[{...item,netAmount:0}]})),{
    total:'0',unattributed:'0',repositories:[],other:null,rows:1
  })
})

test('blank repository labels leave their signed amount unattributed', async () => {
  assert.deepEqual(await read(Response.json({usageItems:[{...item,repositoryName:' \t ',netAmount:-0.25}]})),{
    total:'-0.25',unattributed:'-0.25',repositories:[],other:null,rows:1
  })
})

test('magnitudes and the signed remainder retain precision across the top twenty boundary', async () => {
  const fixed = Array.from({length:18},(_,i)=>({...item,repositoryName:'large-' + i,netAmount:1e18}))
  const usageItems = [...fixed,{...item,repositoryName:'beta',netAmount:4},{...item,repositoryName:'alpha',netAmount:-4},
    {...item,repositoryName:'epsilon',netAmount:2},{...item,repositoryName:'gamma',netAmount:-1},
    {...item,repositoryName:'delta',netAmount:3}]
  const report = await read(rawJson(JSON.stringify({usageItems}).replace('"netAmount":3','"netAmount":4.000000000000000001')))
  assert.equal(report?.total,'18000000000000000005.000000000000000001')
  assert.equal(report.repositories.length,20)
  assert.deepEqual(report.repositories.slice(-2),[{repository:'delta',amount:'4.000000000000000001'},
    {repository:'alpha',amount:'-4'}])
  assert.deepEqual(report.other,{amount:'5',count:3})
})

test('each row requires the organization, date, labels and numeric fields in the GitHub usage schema', async () => {
  for (const field of Object.keys(item)) {
    await assert.rejects(read(Response.json({usageItems:[{...item,[field]:undefined}]})),{code:'invalid_response'})
  }
  for (const patch of [{organizationName:'other'},{organizationName:'example-org '},{date:'2026-03-04T00:00:00Z'},
    {date:'2026-03-03'},{product:' '},{unitType:'a\nb'},{sku:'x'.repeat(513)},{quantity:'100'},
    {netAmount:'0'},{netAmount:null},{currency:'JPY'},{repositoryName:null},{repositoryName:3},
    {repositoryName:'other/repo'},{repositoryName:'x'.repeat(513)}]) {
    await assert.rejects(read(Response.json({usageItems:[item,{...item,...patch}]})),{code:'invalid_response'})
  }
})

test('partial, ambiguously keyed and foreign-currency reports cannot establish a total', async () => {
  const body = {usageItems:[item]}
  for (const response of [Response.json(body,{status:206}), Response.json(body,{headers:{'content-range':'items 0-0/2'}}),
    Response.json(body,{headers:{link:'</next>; rel="next"'}}), Response.json(body,{headers:{'x-next-page':'2'}}),
    Response.json({...body,nextPage:'2'}),Response.json({...body,truncated:true}),Response.json({...body,currency:'GBP'}),
    rawJson(JSON.stringify(body).replace('"netAmount":0.8','"netAmount":1,"netAmount":0.8'))]) {
    await assert.rejects(read(response),{code:'invalid_response'})
  }
})

test('row and transport limits withhold the whole report', async () => {
  for (const response of [Response.json({usageItems:Array(513).fill(item)}),
    rawJson(' '.repeat(256*1024) + '{"usageItems":[]}')]) {
    await assert.rejects(read(response),{code:'response_too_large'})
  }
})

test('invalid dates, personal credentials and alternate origins fail before the request', async () => {
  const noRequest:typeof fetch = async () => { assert.fail('unexpected provider request') }
  for (const day of ['2026-02-30','2026-3-04','2026-03-04T00:00:00Z']) {
    await assert.rejects(readGitHubRepositoryUsage(manifest,credentials,day,noRequest),{code:'invalid_timestamp'})
  }
  await assert.rejects(readGitHubRepositoryUsage(manifest,{...credentials,username:'example-org'},date,noRequest),
    {code:'invalid_credentials'})
  await assert.rejects(readGitHubRepositoryUsage({...manifest,allowedOrigins:['https://example.org']},credentials,date,noRequest),
    {code:'invalid_manifest'})
})

test('GitHub forbidden and throttled reads preserve the transport status and retry deadline', async () => {
  await assert.rejects(read(new Response(null,{status:403})),{code:'unauthorized',httpStatus:403})
  for (const status of [403,429]) {
    await assert.rejects(read(new Response(null,{status,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':'1900000000'}})),
      {code:'rate_limited',httpStatus:status,retryAt:1900000000000})
  }
})
