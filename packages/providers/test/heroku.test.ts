import assert from 'node:assert/strict'
import test from 'node:test'
import { createProviderHttp, type Endpoint } from '../../plugin-sdk/src/index.ts'
import { collectProviderPage, findProvider } from '../src/index.ts'

const now = '2026-11-19T12:00:00.000Z'
const auth = {apiKey:'fixture-key'}
const first = '1cd65244-6f0d-4ec1-8af4-a253a127ce92'
const second = 'c4b728e2-4b73-440d-adc6-90dbee679082'
const invoice = {id:first,total:-0.02,charges_total:0,credits_total:-0.02,number:200,state:1,
  period_start:'10/01/2026',period_end:'10/31/2026',created_at:'2026-11-02T01:00:00+01:00',updated_at:'2026-11-05T00:00:00Z'}
const grant = {id:first,amount:1000,balance:0,updated_at:'2026-11-01T00:00:00Z'}
const partial = (rows:unknown[],range:string) => Response.json(rows,{status:206,headers:{'Next-Range':range}})
type Report = (range:string) => Response
function fixture(invoices:Report,credits:Report = () => Response.json([grant])): typeof fetch {
  return async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://api.heroku.com')
    assert.equal(url.search,'')
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.method,'GET')
    assert.equal(init?.body,undefined)
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'),'Bearer fixture-key')
    assert.equal(headers.get('accept'),'application/vnd.heroku+json; version=3')
    if (url.pathname === '/account/invoices') return invoices(headers.get('range')!)
    assert.equal(url.pathname,'/account/credits')
    return credits(headers.get('range')!)
  }
}
const read = (invoices:Report,credits?:Report) => collectProviderPage('heroku',auth,now,undefined,fixture(invoices,credits))

test('Heroku follows independent HTTP ranges and preserves exact USD values, revisions and source periods', async () => {
  const invoiceRange = 'number ]200..; max=200;'
  const creditRange = 'id ]' + first + '..; max=200;'
  const calls:string[] = []
  const result = await read(range => {
    calls.push(range)
    if (range === 'number ..; max=200;') return partial([invoice],invoiceRange)
    assert.equal(range,invoiceRange)
    const row = {...invoice,id:second.toUpperCase(),number:201,state:99,total:0,charges_total:undefined,credits_total:undefined}
    return Response.json([row])
  },range => {
    calls.push(range)
    if (range === 'id ..; max=200;') return partial([grant],creditRange)
    assert.equal(range,creditRange)
    return new Response('[{"id":"' + second + '","amount":90071992547409915,"balance":1.25,"updated_at":"2026-11-01T00:00:00Z"}]',
      {headers:{'content-type':'application/vnd.heroku+json; version=3'}})
  })
  assert.equal(result.error,undefined)
  assert.deepEqual(calls.sort(),['number ..; max=200;',invoiceRange,'id ..; max=200;',creditRange].sort())
  assert.deepEqual(result.observations.map(p => [p.metricId,p.resourceId,p.value]),[
    ['heroku.invoice_total','invoice/'+first,'-0.02'],['heroku.invoice_charges','invoice/'+first,'0'],
    ['heroku.invoice_credits','invoice/'+first,'-0.02'],['heroku.invoice_total','invoice/'+second,'0'],
    ['heroku.credit_grant_amount','credit/'+first,'10'],['heroku.credit_grant_balance','credit/'+first,'0'],
    ['heroku.credit_grant_amount','credit/'+second,'900719925474099.15'],['heroku.credit_grant_balance','credit/'+second,'0.0125']
  ])
  assert.ok(result.observations.every(p=>p.currency === 'USD' && p.coverage === 'resource' && !p.costEvidence))
  const total = result.observations[0]!
  assert.deepEqual([total.reportedDate,total.providerUpdatedAt,total.periodStart,total.periodEnd],
    ['2026-11-02','2026-11-05T00:00:00.000Z','2026-10-01T00:00:00.000Z','2026-11-01T00:00:00.000Z'])
  assert.equal(result.observations.at(-1)?.periodEnd,undefined)
})

test('Heroku rejects truncated, duplicated, oversized or malformed invoice lists and refreshes successful reports independently', async () => {
  const invalid:Report[] = [
    () => Response.json([invoice],{status:206}), () => partial([invoice],'id ]123..'),
    () => partial([invoice],'number https://invalid.example/..'), () => partial([],'number ]120..'),
    () => partial([invoice],'number ]120..'), () => Response.json([invoice,{...invoice,id:first.toUpperCase()}]),
    () => Response.json([invoice],{headers:{'Next-Range':'number ]120..'}}),
    () => Response.json([invoice],{status:201}), () => Response.json(Array(201).fill(invoice)),
    ...[{id:'a-name'},{currency:'CAD'},{period_end:'02/29/2026'},{period_start:'11/01/2026'},
      {period_end:'11/30/2026'},{updated_at:'2026-11-30T00:00:00Z'},{total:'0.01'},{total:null}]
      .map(change=>()=>Response.json([{...invoice,...change}]))
  ]
  let calls = 0
  invalid.push(()=>partial([{...invoice,id:second}],'number ]' + ++calls + '..'))
  for (const response of invalid) {
    const result = await read(response)
    assert.equal(result.error,'invalid_response')
    assert.ok(result.observations.length && result.observations.every(p=>p.resourceId === 'credit/'+first))
    assert.deepEqual(result.refreshMetricIds,['heroku.credit_grant_amount','heroku.credit_grant_balance'])
  }
  assert.equal(calls,4)
  const empty = await read(()=>Response.json([]),()=>Response.json([]))
  assert.deepEqual(empty.observations,[])
  assert.equal(empty.refreshMetricIds?.length,5)
})

test('Heroku keeps good invoices on credit refusal, rate limit, and malformed credit responses', async () => {
  const emptyValue = await read(()=>Response.json([{...invoice,total:0,charges_total:undefined,credits_total:0}]),
    ()=>Response.json([{...grant,amount:undefined}]))
  assert.deepEqual(emptyValue.observations.map(p=>[p.metricId,p.value]),[
    ['heroku.invoice_total','0'],['heroku.invoice_credits','0'],['heroku.credit_grant_balance','0']
  ])
  for (const [response,expected] of [
    [new Response(null,{status:403}),'unauthorized'],[new Response(null,{status:429,headers:{'retry-after':'60'}}),'rate_limited'],
    [Response.json([grant,{...grant,id:first.toUpperCase()}]),'invalid_response'],[Response.json([{...grant,balance:'1.25'}]),'invalid_response']
  ] as const) {
    const result = await read(()=>Response.json([invoice]),()=>response)
    assert.equal(result.error,expected)
    assert.deepEqual(result.refreshMetricIds,['heroku.invoice_total','heroku.invoice_charges','heroku.invoice_credits'])
    assert.ok(result.observations.every(p=>p.resourceId === 'invoice/'+first))
    if (expected === 'rate_limited') assert.ok(result.retryAt)
  }
})

test('Heroku restricts its token to two fixed routes and server-issued header continuations', async () => {
  const manifest = findProvider('heroku')!
  const noFetch = () => { throw new Error('unexpected network call') }
  for (const endpoint of [
    {auth:'bearer',path:'/account/invoices'},{auth:'heroku',path:'/teams/example/invoices'},
    {auth:'heroku',path:'/account/credits?code1=x'},{auth:'heroku',path:'/account/invoices',origin:'https://invalid.example'},
    {auth:'heroku',path:'/account/credits',emptyPost:true}
  ] satisfies Endpoint[]) assert.throws(()=>createProviderHttp(manifest,endpoint,auth,noFetch),{code:'invalid_manifest'})
  const http = createProviderHttp(manifest,{auth:'heroku',path:'/account/credits'},auth,noFetch)
  await assert.rejects(http.get('id ]other..'),{code:'unsupported_cursor'})
})
