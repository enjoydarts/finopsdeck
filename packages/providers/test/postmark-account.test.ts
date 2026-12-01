import test from 'node:test'
import assert from 'node:assert/strict'
import { collectPostmarkResourcePage, findProvider, listPostmarkResources, syncProviderPage } from '../src/index.ts'

const manifest = findProvider('postmark')!
const credentials = {accountToken:'example-account-only'}
const now = '2026-11-30T12:00:00Z'
const secrets = /example-account-only|example-server-token|private-webhook/
const server = (id: number) => ({ID:id,Name:'Server ' + id,ApiTokens:['example-server-token-' + id],
  InboundHookUrl:'https://example.test/private-webhook'})

test('account discovery returns stable IDs and names across pages and never returns tokens or webhook settings', async () => {
  assert.ok(manifest.fields.some(field => field.id==='accountToken'))
  const read: typeof fetch = async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin + url.pathname,'https://api.postmarkapp.com/servers')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('x-postmark-account-token'),credentials.accountToken)
    assert.equal(headers.get('x-postmark-server-token'),null)
    const offset = Number(url.searchParams.get('offset'))
    assert.equal(url.searchParams.get('count'),'1')
    return Response.json({TotalCount:2,Servers:[1,2].slice(offset,offset + 1).map(server)})
  }
  const first = await listPostmarkResources(manifest,credentials,now,read)
  const last = await listPostmarkResources(manifest,credentials,now,read,first.nextCursor)
  assert.equal(first.nextCursor,'v1:1:2')
  assert.deepEqual(last.resources,[{id:'server/2',name:'Server 2'}])
  assert.equal(last.observations?.[0]?.value,'2')
  assert.doesNotMatch(JSON.stringify(first),secrets)
  await assert.rejects(listPostmarkResources(manifest,credentials,now,async () => assert.fail(),'/unknown'),{code:'unsupported_cursor'})
  await assert.rejects(listPostmarkResources(manifest,credentials,now,async () => Response.json({TotalCount:1,Servers:[]})),{code:'invalid_response'})
})

test('per-server credentials are sent only to fixed stats reads and unavailable sibling servers keep a partial status', async () => {
  const calls: string[] = []
  const read: typeof fetch = async (input,init) => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    assert.equal(url.origin,'https://api.postmarkapp.com')
    assert.equal(init?.method,'GET')
    calls.push(url.pathname)
    if (url.pathname.startsWith('/servers/')) {
      assert.equal(headers.get('x-postmark-account-token'),credentials.accountToken)
      assert.equal(headers.get('x-postmark-server-token'),null)
      if (url.pathname === '/servers/2') return new Response(null,{status:403})
      return Response.json(server(1))
    }
    assert.equal(headers.get('x-postmark-account-token'),null)
    assert.equal(headers.get('x-postmark-server-token'),'example-server-token-1')
    if(url.pathname==='/message-streams')return Response.json({MessageStreams:[],TotalCount:0})
    assert.equal(url.searchParams.get('fromdate'),'2026-11-23')
    assert.equal(url.searchParams.get('todate'),'2026-11-23')
    if (url.pathname === '/stats/outbound/sends') return Response.json({Sent:0,Days:[]})
    assert.equal(url.pathname,'/stats/outbound')
    return Response.json({Bounced:3})
  }
  const result = await collectPostmarkResourcePage(manifest,credentials,['server/1'],now,{date:'2026-11-23',fetcher:read})
  const denied=await collectPostmarkResourcePage(manifest,credentials,['server/2'],now,{date:'2026-11-23',fetcher:read})
  assert.deepEqual(calls,['/servers/1','/stats/outbound/sends','/stats/outbound','/message-streams','/servers/2'])
  assert.deepEqual(result.observations.map(point => [point.metricId,point.resourceId,point.coverage,point.value,point.periodEnd]),[
    ['postmark.daily_emails_sent','server/1','resource','0','2026-11-24T05:00:00.000Z'],
    ['postmark.daily_bounced','server/1','resource','3','2026-11-24T05:00:00.000Z']
  ])
  assert.equal(denied.error,'unauthorized')
  assert.equal(result.error,undefined)
  assert.doesNotMatch(JSON.stringify(result),secrets)
  const wrong = await collectPostmarkResourcePage(manifest,credentials,['server/1'],now,{fetcher:async input => {
    assert.equal(new URL(String(input)).pathname,'/servers/1')
    return Response.json(server(9))
  }})
  assert.equal(wrong.error,'invalid_response')
  assert.deepEqual(wrong.observations,[])
})

test('saved server-token connections retain single-server scope for both sync paths', async () => {
  const legacy = {apiKey:'older-server-key'}
  for (const request of [{kind:'snapshot' as const},{kind:'history' as const,date:'2026-11-25'}]) {
    const result = await syncProviderPage('postmark',legacy,{...request,observedAt:now},async (input,init) => {
      assert.equal(new Headers(init?.headers).get('x-postmark-server-token'),legacy.apiKey)
      const path = new URL(String(input)).pathname
      if(path==='/message-streams')return Response.json({MessageStreams:[],TotalCount:0})
      if(path==='/deliverystats')return Response.json({InactiveMails:0,Bounces:[]})
      assert.ok(['/stats/outbound','/stats/outbound/sends'].includes(path))
      return Response.json(path.endsWith('/sends') ? {Sent:0,Days:[]} : {Bounced:3})
    })
    assert.equal(result.resources,undefined)
    assert.ok(result.observations.every(point => point.resourceId === 'server' && point.coverage === 'resource'))
  }
})
