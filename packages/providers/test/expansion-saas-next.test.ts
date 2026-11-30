import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderPage,collectProviderHistory} from '../src/index.ts'

const now='2026-11-12T06:00:00.000Z'
const credentials={apiKey:'example'}
function upstream(url:string,header:string,key:string,payload:unknown):typeof fetch {
  return async (input,init)=>{
    assert.equal(String(input),url)
    assert.equal(init?.method,'GET')
    assert.equal(new Headers(init?.headers).get(header),key)
    return Response.json(payload)
  }
}
const examples=[
  ['cloudconvert','https://api.cloudconvert.com/v2/users/me','authorization','Bearer example',{data:{credits:0}},['0']],
  ['pdfco','https://api.pdf.co/v1/account/credit/balance','x-api-key','example',{remainingCredits:123456},['123456']],
  ['pdfshift','https://api.pdfshift.io/v3/credits/usage','x-api-key','example',{success:true,credits:{used:950,base:800,total:1200,remaining:250}},['950','800','1200','250']],
  ['convertapi','https://v2.convertapi.com/user','authorization','Bearer example',{Active:true,ConversionsTotal:500,ConversionsConsumed:45},['45','500']],
  ['bannerbear','https://api.bannerbear.com/v2/account','authorization','Bearer example',{api_usage:391,api_quota:1000,current_project:{templates:32}},['391','1000']]
] as const
for (const [id,url,header,key,payload,values] of examples) {
  test(id+' reads the account credit report with its documented authorization',async()=>{
    const page=await collectProviderPage(id,credentials,now,undefined,upstream(url,header,key,payload))
    assert.deepEqual(page.observations.map(x=>x.value),values)
    assert.ok(page.observations.every(x=>x.coverage==='account' && !x.currency))
  })
}
test('GitLab.com reads billing and CI totals from a top-level group and excludes personal/subgroup namespaces',async()=>{
  const url='https://gitlab.com/api/v4/namespaces/34'
  const auth={...credentials,organizationId:'34'}
  const response={kind:'group',parent_id:null,seats_in_use:5,max_seats_used:6,billable_members_count:5,
    ci_minutes_usage:{total_minutes_used:450,monthly_minutes_used:400,purchased_minutes_used:50}}
  const page=await collectProviderPage('gitlab',auth,now,undefined,upstream(url,'authorization','Bearer example',response))
  assert.deepEqual(page.observations.map(x=>x.value),['5','6','5','450','400','50'])
  for (const row of [{...response,parent_id:42},{...response,kind:'user'}]) {
    await assert.rejects(collectProviderPage('gitlab',auth,now,undefined,upstream(url,'authorization','Bearer example',row)),{code:'invalid_response'})
  }
})
test('Fastly preserves invoice currency and the exclusive UTC monthly window for posted invoices',async()=>{
  const invoice={invoice_id:'24',customer_id:'abc',currency_code:'EUR',monthly_transaction_amount:'123.45',
    billing_start_date:'2026-10-01T00:00:00Z',billing_end_date:'2026-10-31T00:00:00Z',invoice_posted_on:'2026-11-02T12:00:00Z'}
  const base='https://api.fastly.com/billing/v3/invoices'
  const payload={data:[invoice],meta:{next_cursor:null,total:1}}
  const page=await collectProviderPage('fastly',credentials,now,undefined,upstream(base+'?limit=1','Fastly-Key','example',payload))
  assert.equal(page.observations[0]?.value,'123.45')
  assert.equal(page.observations[0]?.currency,'EUR')
  assert.equal(page.observations[0]?.costEvidence?.billedCost,'123.45')
  const url=base+'?limit=100&billing_start_date=2026-10-01&billing_end_date=2026-10-31'
  const history=await collectProviderHistory('fastly',credentials,'2026-10-31',now,upstream(url,'Fastly-Key','example',payload))
  assert.equal(history.observations[0]?.periodStart,'2026-10-01T00:00:00.000Z')
  assert.equal(history.observations[0]?.periodEnd,'2026-11-01T00:00:00.000Z')
  await assert.rejects(collectProviderHistory('fastly',credentials,'2026-10-31',now,upstream(url,'Fastly-Key','example',{
    ...payload,meta:{next_cursor:'second-page'}
  })),{code:'invalid_response'})
})
