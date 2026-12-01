import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { collectProvider } from '../src/index.ts'

const asOf = '2026-11-29T16:00:00.000Z'
const key = {apiKey:'fixture-wave-key'}
const neon = {...key,organizationId:'org-example-456',projectId:'example-day-123'}
const github = {...key,organization:'example-org'}
const json = (text: string) => new Response(text,{headers:{'content-type':'application/json'}})
const fixture = (id: string) => readFile(new URL('./fixtures/' + id + '.json',import.meta.url),'utf8')
const example = [
  {id:'neon',credentials:neon,origin:'https://console.neon.tech',path:'/api/v2/consumption_history/v2/projects',
    params:{org_id:neon.organizationId,project_ids:neon.projectId,metrics:'public_network_transfer_bytes,private_network_transfer_bytes,functions_egress_bytes,compute_unit_seconds,root_branch_bytes_month,child_branch_bytes_month,instant_restore_bytes_month,snapshot_storage_bytes_month,extra_branches_month,functions_active_capacity_microseconds,functions_waiting_capacity_microseconds,functions_invocations,ai_gateway_input_tokens,ai_gateway_output_tokens,ai_gateway_total_tokens,ai_gateway_cached_input_tokens,ai_gateway_cache_creation_tokens,ai_gateway_reasoning_tokens,object_storage_bytes_month,object_storage_network_transfer_bytes',granularity:'daily',from:'2026-11-28T00:00:00.000Z',to:'2026-11-29T00:00:00.000Z'},
    ids:['public_network_transfer','private_network_transfer','functions_egress'],values:['9007199254740993','0','1024'],resource:'project/example-day-123'},
  {id:'github',credentials:github,origin:'https://api.github.com',path:'/organizations/example-org/settings/billing/ai_credit/usage',params:{year:'2026',month:'11',day:'28'},
    ids:['daily_ai_credit_cost','daily_ai_gross_amount','daily_ai_discount_amount','daily_ai_gross_credits','daily_ai_discount_credits','daily_ai_net_credits'],values:['1.00000000000000001','1.00000000000000001','0','100.000000000000001','0','100.000000000000001'],resource:'organization/example-org'}
]
for (const value of example) {
  test(value.id + ' uses the scoped read and returns exact measurements', async () => {
    const payload = await fixture(value.id)
    let calls = 0
    const observations = await collectProvider(value.id,value.credentials,asOf,async (input,init) => {
      calls++
      const url = new URL(String(input))
      assert.equal(url.origin,value.origin)
      if (url.pathname !== value.path) return new Response(null,{status:403})
      assert.equal(url.pathname,value.path)
      assert.deepEqual(Object.fromEntries(url.searchParams),value.params)
      assert.equal(init?.method,'GET')
      assert.equal(init?.redirect,'manual')
      const headers = new Headers(init?.headers)
      if (value.id === 'github') {
        assert.equal(headers.get('accept'),'application/vnd.github+json')
        assert.equal(headers.get('user-agent'),'FinOpsDeck')
        assert.equal(headers.get('x-github-api-version'),'2026-03-10')
      }
      assert.equal(headers.get('authorization'),'Bearer ' + key.apiKey)
      return json(payload)
    })
    assert.equal(calls,value.id === 'github' ? 3 : 2)
    assert.deepEqual(observations.map(m => m.metricId),value.ids.map(id => value.id + '.' + id))
    assert.deepEqual(observations.map(m => m.value),value.values)
    for (const observation of observations) {
      assert.equal(observation.resourceId,value.resource)
      assert.equal(observation.coverage,value.id === 'neon' ? 'resource' : 'account')
      assert.equal(observation.periodStart,'2026-11-28T00:00:00.000Z')
      assert.equal(observation.periodEnd,'2026-11-29T00:00:00.000Z')
    }
    if (value.id === 'github') assert.equal(observations[0]?.currency,'USD')
  })
}
test('Brevo retains all present aggregate event counts when the other reads are denied', async () => {
  const payload = await fixture('brevo')
  const paths:string[] = []
  const points = await collectProvider('brevo',key,asOf,async (input,init) => {
    const url = new URL(String(input))
    paths.push(url.pathname+url.search)
    assert.equal(url.origin,'https://api.brevo.com')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('api-key'),key.apiKey)
    assert.equal(headers.has('authorization'),false)
    return url.pathname==='/v3/smtp/statistics/aggregatedReport'?json(payload):new Response(null,{status:403})
  })
  assert.deepEqual(paths.sort(),[
    '/v3/account','/v3/smtp/statistics/aggregatedReport?days=1',
    '/v3/smtp/statistics/reports?limit=2&startDate=2026-11-28&endDate=2026-11-28',
    '/v3/transactionalSMS/statistics/reports?startDate=2026-11-28&endDate=2026-11-28'
  ])
  assert.deepEqual(points.map(p=>[p.metricId,p.resourceId,p.value]),[
    ['brevo.today_requests','account','950'],['brevo.today_delivered','account','918'],
    ['brevo.today_event_count','event/hardBounces','6'],['brevo.today_event_count','event/softBounces','7']
  ])
  assert.ok(points.every(p=>p.reportedDate==='2026-11-29'&&p.periodStart===undefined&&p.periodEnd===undefined))
})
test('rejects mismatched resources, report dates and incomplete costs', async () => {
  const report = JSON.parse(await fixture('github'))
  for (const invalid of [{...report,organization:'another-org'}, {...report,timePeriod:{year:2026}},
    {...report,usageItems:[{unitType:'credits'}]}, {...report,usageItems:[{unitType:'minutes',netAmount:45}]}]) {
    await assert.rejects(collectProvider('github',github,asOf,async input=>String(input).includes('/ai_credit/usage') ? Response.json(invalid) : new Response(null,{status:403})),{code:'invalid_response'})
  }
  const project = JSON.parse(await fixture('neon'))
  for (const change of ['id','date','duplicate','empty','ambiguousPeriod']) {
    const copy = structuredClone(project)
    const p = copy.projects[0]
    const bucket = p.periods[0].consumption[0]
    if (change === 'id') p.project_id = 'other-project'
    if (change === 'date') bucket.timeframe_end = asOf
    if (change === 'duplicate') bucket.metrics.push(bucket.metrics[0])
    if (change === 'empty') bucket.metrics = []
    if (change === 'ambiguousPeriod') p.periods.push(p.periods[0])
    await assert.rejects(collectProvider('neon',neon,asOf,async()=>Response.json(copy)),{code:'invalid_response'})
  }
  const row = await collectProvider('brevo',key,asOf,async()=>Response.json({range:'2026-11-29|2026-11-29',delivered:0}))
  assert.deepEqual(row.map(m=>m.metricId),['brevo.today_delivered'])
  for (const range of ['2026-01-01|2026-11-29','2026-01-01|2026-01-01']) {
    await assert.rejects(collectProvider('brevo',key,asOf,async()=>Response.json({range,requests:99})),{code:'invalid_response'})
  }
})
test('external resource identifiers cannot add new URL parameters or paths', async () => {
  for (const [id,credentials] of [['github',{...github,organization:'../private'}],['neon',{...neon,projectId:'a&org_id=other'}],['neon',{...neon,organizationId:'%26q'}]] as const) {
    await assert.rejects(collectProvider(id,credentials,asOf,async()=>assert.fail('unexpected request')),{code:'invalid_credentials'})
  }
})
test('Mailgun reads the US account custom monthly sending limit', async () => {
  const text = await fixture('mailgun')
  let calls = 0
  const rows = await collectProvider('mailgun',key,asOf,async(input,init) => {
    calls++
    if (String(input) !== 'https://api.mailgun.net/v5/accounts/limit/custom/monthly') return new Response(null,{status:403})
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Basic ' + btoa('api:' + key.apiKey))
    return json(text)
  })
  assert.equal(calls,15)
  assert.deepEqual(rows.map(r=>[r.metricId,r.value,r.unit,r.kind,r.resourceId]),[
    ['mailgun.monthly_messages_sent','1251','emails','period_total','region/us'],
    ['mailgun.monthly_custom_limit','16000','emails','limit','region/us'],
    ['mailgun.monthly_custom_remaining','14749','emails','gauge','region/us']
  ])
  for (const invalid of [{period:'1d',current:10,limit:50},{period:'1m',current:10},{period:'1m',current:-1,limit:50}]) {
    await assert.rejects(collectProvider('mailgun',key,asOf,async()=>Response.json(invalid)),{code:'invalid_response'})
  }
  await assert.rejects(collectProvider('mailgun',key,asOf,async()=>new Response(null,{status:404})),{code:'upstream_error'})
})
