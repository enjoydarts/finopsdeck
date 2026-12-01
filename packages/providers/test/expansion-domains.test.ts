import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectProviderHistory,collectProviderPage} from '../src/index.ts'

const now = '2026-11-30T12:00:00.000Z'

test('registrar balances use fixed connection endpoints and keep their original currency',async () => {
  const dynadot = await collectProviderPage('dynadot',{apiKey:'sample'},now,undefined,async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://api.dynadot.com')
    assert.equal(url.pathname,'/api3.json')
    if (url.searchParams.get('command')!=='get_account_balance') return new Response(null,{status:403})
    assert.deepEqual(Object.fromEntries(url.searchParams),{command:'get_account_balance',key:'sample'})
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),null)
    return Response.json({GetAccountBalanceResponse:{ResponseCode:0,Status:'success',BalanceList:[
      {Currency:'EUR',Amount:'0'},{Currency:'USD',Amount:'935.0140000000001'}
    ]}})
  })
  assert.deepEqual(dynadot.observations.map(p => [p.value,p.currency]),[['0','EUR'],['935.0140000000001','USD']])
  const namesilo = await collectProviderPage('namesilo',{apiKey:'sample',billingCurrency:'EUR'},now,undefined,async (input,init) => {
    if (new URL(String(input)).pathname!=='/apibatch/getAccountBalance') return new Response(null,{status:403})
    assert.equal(String(input),'https://www.namesilo.com/apibatch/getAccountBalance?version=1&type=json&key=sample')
    assert.equal(init?.redirect,'manual')
    return Response.json({request:{operation:'getAccountBalance'},reply:{code:300,detail:'success',balance:4.75}})
  })
  assert.deepEqual(namesilo.observations.map(p => [p.value,p.currency]),[['4.75','USD']])
  await assert.rejects(collectProviderPage('namesilo',{apiKey:'sample',orderCurrency:'invalid'},now,undefined,
    async () => assert.fail('invalid currency reached vendor')),{code:'invalid_credentials'})
})

test('Gandi only assigns denomination to the fields backed by the source or the confirmed invoice currency',async () => {
  const fetcher: typeof fetch = async input => {
    if(new URL(String(input)).pathname==='/v5/domain/domains') return new Response(null,{status:403})
    assert.equal(String(input),'https://api.gandi.net/v5/billing/info/org-2')
    return Response.json({grid:'A',annual_balance:50,outstanding_amount:5.1,prepaid:{amount:0,currency:'USD',warning_threshold:10}})
  }
  const credentials = {organizationId:'org-2',apiKey:'fake'}
  const base = await collectProviderPage('gandi',credentials,now,undefined,fetcher)
  assert.deepEqual(base.observations.filter(p=>p.unit==='money').map(p => [p.metricId,p.value,p.currency]),[
    ['gandi.account_balance','0','USD'],['gandi.prepaid_warning_threshold','10','USD']
  ])
  const page = await collectProviderPage('gandi',{...credentials,billingCurrency:'EUR'},now,undefined,fetcher)
  assert.deepEqual(page.observations.slice(2).filter(p=>p.unit==='money').map(p => [p.metricId,p.value,p.currency]),[
    ['gandi.rolling_12_month_purchases','50','EUR'],['gandi.uninvoiced_term_orders','5.1','EUR']
  ])
})

test('DNSimple distinguishes issued invoices, collected-state gross totals and wallet funding by issue date',async () => {
  const credentials = {organizationId:'207',apiKey:'test',billingCurrency:'EUR'}
  const page = await collectProviderHistory('dnsimple',credentials,'2026-10-10',now,async (input,init) => {
    const url = new URL(String(input))
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer test')
    if (url.pathname === '/v2/207/dns_analytics') return new Response(null,{status:403})
    assert.equal(url.pathname,'/v2/207/billing/charges')
    assert.deepEqual(Object.fromEntries(url.searchParams),{per_page:'100',start_date:'2026-10-09',end_date:'2026-10-12',page:'1'})
    const common = {invoiced_at:'2026-10-10T18:00:00Z',balance_amount:'0.10',total_amount:'0.25',
      items:[{product_type:'domain-renewal',product_reference:'example.invalid',amount:'0.25'}]}
    return Response.json({pagination:{current_page:1,per_page:100,total_pages:1,total_entries:2},data:[
      {...common,reference:'1',state:'collected'},{...common,reference:'2',state:'refunded'}
    ]})
  })
  assert.equal(page.error,undefined)
  assert.deepEqual(page.observations.filter(p => p.kind === 'cost').map(p=>[p.resourceId,p.value]),[
    ['invoice/207/1','0.25'],['invoice/207/2','0.25']
  ])
  assert.deepEqual(page.observations.filter(p => p.metricId.startsWith('dnsimple.daily_')).map(p=>[p.metricId,p.value]),[
    ['dnsimple.daily_issued_charges','0.5'],['dnsimple.daily_collected_charges','0.25'],
    ['dnsimple.daily_refunded_charges','1'],['dnsimple.daily_product_charges','0.5']
  ])
  assert.ok(!JSON.stringify(page).includes('example.invalid'))
})
