import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { collectProvider } from '../src/index.ts'
import { mapCostRecords } from '../src/cost-mapping.ts'

const asOf = '2026-11-29T11:00:00Z'
const start = '2026-11-28T00:00:00.000Z'
const end = '2026-11-29T00:00:00.000Z'
const vercel = {apiKey:'synthetic-vercel',organizationId:'org_example'}
const sentry = {apiKey:'synthetic-sentry',organization:'example',projectId:'123456'}
const source = (file: string) => readFile(new URL('./fixtures/' + file,import.meta.url),'utf8')
const jsonl = (text: string, media = 'application/jsonl') => new Response(text,{headers:{'content-type':media}})

test('Vercel sums organization billed cost after reading the complete JSONL stream', async () => {
  const body = await source('vercel.jsonl')
  let calls = 0
  const rows = await collectProvider('vercel',vercel,asOf,async(input,init) => {
    calls++
    const url = new URL(String(input))
    assert.equal(url.origin + url.pathname,'https://api.vercel.com/v1/billing/charges')
    assert.deepEqual(Object.fromEntries(url.searchParams),{orgId:'org_example',from:start,to:end})
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'),'Bearer synthetic-vercel')
    assert.equal(headers.get('accept'),'application/jsonl')
    return jsonl(body.replaceAll('\n','\r\n'))
  })
  assert.equal(calls,1)
  assert.equal(rows.length,1)
  assert.deepEqual(rows[0],{
    metricId:'vercel.daily_billed_cost',kind:'cost',unit:'money',value:'16.900000000000000123',currency:'USD',
    resourceId:'organization/org_example',observedAt:'2026-11-29T11:00:00.000Z',source:'api',quality:'actual',
    coverage:'account',completeness:'complete',periodStart:start,periodEnd:end,
    costEvidence:{billedCost:'16.900000000000000123',billingAccountId:'org_example',focusInputVersion:'1.3'}
  })
  const [charge] = await mapCostRecords('vercel','connection',rows)
  assert.equal(charge?.sourceType,'native_focus')
  assert.equal(charge?.billedCost,'16.900000000000000123')
  assert.equal(charge?.chargePeriodStart,start)
  assert.match(charge?.billingAccountKey ?? '',/^[0-9a-f]{64}$/)
  const wrongWindow = body.replace('2026-11-28','2026-11-27')
  for (const malformed of ['', body + '{"err":1}',body + '{',wrongWindow,body.replace('USD','invalid')]) {
    await assert.rejects(collectProvider('vercel',vercel,asOf,async()=>jsonl(malformed)),{code:'invalid_response'})
  }
  await assert.rejects(collectProvider('vercel',vercel,asOf,async()=>jsonl(body,'application/json')),{code:'invalid_response'})
  await assert.rejects(collectProvider('vercel',vercel,asOf,async()=>jsonl(body.repeat(1000))),{code:'response_too_large'})
})

test('Sentry isolates attachment bytes by project, outcome and daily interval', async () => {
  const body = await source('sentry.json')
  let calls = 0
  const rows = await collectProvider('sentry',sentry,asOf,async(input,init) => {
    calls++
    const url = new URL(String(input))
    assert.equal(url.origin + url.pathname,'https://sentry.io/api/0/organizations/example/stats_v2/')
    assert.deepEqual(url.searchParams.getAll('groupBy'),['category','outcome'])
    if (url.searchParams.get('category') !== 'attachment' || url.searchParams.get('field') !== 'sum(quantity)') {
      return new Response(null,{status:403})
    }
    for (const [key,value] of Object.entries({field:'sum(quantity)',interval:'1d',category:'attachment',project:'123456',start,end})) {
      assert.equal(url.searchParams.get(key),value)
    }
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer synthetic-sentry')
    return new Response(body,{headers:{'content-type':'application/json'}})
  })
  assert.equal(calls,5)
  assert.deepEqual(rows.map(r=>[r.metricId,r.value]),[
    ['sentry.accepted_attachment_bytes','9007199254740993'],['sentry.rate_limited_attachment_bytes','0']
  ])
  for (const row of rows) {
    assert.equal(row.coverage,'resource')
    assert.equal(row.resourceId,'project/123456')
    assert.equal(row.unit,'bytes')
    assert.equal(row.periodStart,start)
    assert.equal(row.periodEnd,end)
  }
  const parsed = JSON.parse(body)
  const attachments = (input: RequestInfo | URL, payload: unknown) => {
    const query = new URL(String(input)).searchParams
    return query.get('category') === 'attachment' && query.get('field') === 'sum(quantity)'
      ? Response.json(payload) : new Response(null,{status:403})
  }
  const empty = await collectProvider('sentry',sentry,asOf,async()=>Response.json({...parsed,groups:[]}))
  assert.deepEqual(empty,[])
  for (const patch of [{end:start},{groups:[parsed.groups[0],parsed.groups[0]]},{intervals:[end]},
    {groups:[{by:{outcome:'accepted',category:'error'},series:{'sum(quantity)':[4]}}]}]) {
    await assert.rejects(collectProvider('sentry',sentry,asOf,async input=>attachments(input,{...parsed,...patch})),{code:'invalid_response'})
  }
  const inclusive = {...parsed,intervals:[start,end],groups:[
    {by:{category:'attachment',outcome:'accepted'},totals:{'sum(quantity)':87},series:{'sum(quantity)':[20,67]}}
  ]}
  const explicit = await collectProvider('sentry',sentry,asOf,async input=>attachments(input,inclusive))
  assert.deepEqual(explicit.map(r=>r.value),['20'])
  await assert.rejects(collectProvider('sentry',{...sentry,projectId:'-1'},asOf,async()=>assert.fail()),{code:'invalid_credentials'})
})
