import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectProviderPage} from '../src/index.ts'

const now = '2026-11-30T12:00:00.000Z'
const authId = 'MAtestAccount123'

test('communications balances preserve currency, native credits, zero and current limits',async () => {
  for (const [id,url,credentials,auth,payload,wanted] of [
    ['telnyx','https://api.telnyx.com/v2/balance',{apiKey:'test'},'Bearer test',
      {data:{currency:'EUR',balance:'-1.03',available_credit:'10',credit_limit:'20'}},
      [['account_balance','-1.03','EUR'],['available_credit','10','EUR'],['credit_limit','20','EUR']]],
    ['bird','https://rest.messagebird.com/balance',{apiKey:'test'},'AccessKey test',
      {payment:'prepaid',type:'credits',amount:0},[['account_credits','0',undefined]]],
    ['plivo','https://api.plivo.com/v1/Account/' + authId + '/', {apiKey:'test',authId},
      'Basic ' + btoa(authId + ':test'),{auth_id:authId,cash_credits:'5.070000000000001',email:'ignored@example.test'},
      [['account_balance','5.070000000000001','USD']]],
    ['bulksms','https://api.bulksms.com/v1/profile',{apiKey:'test',keyId:'TEST01'},
      'Basic ' + btoa('TEST01:test'),{credits:{balance:6.45},quota:{size:100,remaining:0}},
      [['account_credits','6.45',undefined],['daily_message_limit','100',undefined],['daily_messages_remaining','0',undefined]]]
  ] as const) {
    const page = await collectProviderPage(id,credentials,now,undefined,async (input,init) => {
      if(id==='bird'&&new URL(String(input)).pathname.startsWith('/reporting/'))return new Response(null,{status:403})
      if(id==='plivo'&&String(input).includes('/UsageSummary/'))return new Response(null,{status:403})
      if(id==='bulksms'&&new URL(String(input)).pathname==='/v1/messages')return new Response(null,{status:403})
      assert.equal(String(input),url)
      assert.equal(init?.method,'GET')
      assert.equal(init?.redirect,'manual')
      assert.equal(new Headers(init?.headers).get('authorization'),auth)
      return Response.json(payload)
    })
    assert.deepEqual(page.observations.map(point => [point.metricId.slice(id.length+1),point.value,point.currency]),wanted)
    assert.ok(!JSON.stringify(page).includes('ignored@example.test'))
  }
  assert.deepEqual((await collectProviderPage('bird',{apiKey:'test'},now,undefined,
    async () => Response.json({payment:'postpaid',type:'euros',amount:0}))).observations,[])
  await assert.rejects(collectProviderPage('plivo',{apiKey:'test',authId:'SAsubaccount123'},now,undefined,
    async () => assert.fail('subaccount credentials reached the provider')),{code:'invalid_credentials'})
})
