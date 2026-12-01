import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectProviderHistory,collectProviderPage,findProvider} from '../src/index.ts'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'

const at='2026-12-01T13:00:00.000Z', date='2026-11-23', credentials={apiKey:'synthetic-key'}
const id='48eff763-ea80-4345-b688-78249eb165a8'
const child='d1e299c9-068d-43b7-b6a5-6f794d6c5883', parent='8c967c5f-fc9b-4ad9-9187-39f11c0dc361'
const options={data:[{product:'messaging',product_dimensions:['currency','direction'],product_metrics:['cost','count','parts']}]}
const list=(data:unknown[],pageSize=25)=>Response.json({data,meta:{page_number:1,page_size:pageSize,total_results:data.length,total_pages:data.length?1:0}})

test('Telnyx keeps native balance, invoices, manager caps, and product-specific cost in separate scopes',async()=>{
  const urls:URL[]=[]
  const fetcher:typeof fetch=async(input,init)=>{
    const u=new URL(String(input)); urls.push(u)
    assert.equal(u.origin,'https://api.telnyx.com')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer synthetic-key')
    switch(u.pathname) {
      case '/v2/balance':return Response.json({data:{record_type:'balance',balance:'-1.50',currency:'EUR',credit_limit:'20',available_credit:'18.50',pending:'0'}})
      case '/v2/invoices':return list([{invoice_id:id,paid:false,period_start:'2026-10-01',period_end:'2026-10-31',url:'https://unused.example/'}])
      case '/v2/managed_accounts':return list([{id:child,manager_account_id:parent,record_type:'managed_account',rollup_billing:true}])
      case '/v2/managed_accounts/'+child:return Response.json({data:{id:child,manager_account_id:parent,record_type:'managed_account',rollup_billing:true,balance:{balance:'500',currency:'EUR'}}})
      case '/v2/managed_accounts/allocatable_global_outbound_channels':return Response.json({data:{record_type:'allocatable_global_outbound_channels',allocatable_global_outbound_channels:50,total_global_channels_allocated:42}})
      case '/v2/usage_reports/options':return Response.json(options)
      case '/v2/usage_reports':
        assert.equal(u.searchParams.get('start_date'),'2026-11-30T00:00:00Z')
        assert.equal(u.searchParams.get('end_date'),'2026-12-01T00:00:00Z')
        return list([{currency:'EUR',product:'messaging',direction:'outbound',cost:0.03,count:2,parts:3}],100)
      default:throw new Error('Unexpected route')
    }
  }
  const seen=[]
  let cursor:string|undefined
  do {
    const page=await collectProviderPage('telnyx',credentials,at,cursor,fetcher)
    seen.push(...page.observations)
    cursor=page.nextCursor
  } while(cursor)
  const point=(k:string)=>seen.find(o=>o.metricId==='telnyx.'+k)
  assert.equal(point('account_balance')?.value,'-1.5')
  assert.equal(point('pending_amount')?.value,'0')
  assert.equal(point('invoice_paid')?.value,'0')
  assert.equal(point('invoice_paid')?.periodEnd,'2026-11-01T00:00:00.000Z')
  assert.equal(point('managed_account_balance'),undefined)
  assert.equal(point('global_channels_available')?.value,'8')
  assert.equal(point('daily_product_cost')?.currency,'EUR')
  assert.equal(point('daily_product_cost')?.kind,'period_total')
  assert.equal(point('daily_product_usage')?.value,'2')
  assert.deepEqual(urls.filter(u=>u.pathname==='/v2/usage_reports').map(u=>u.searchParams.get('managed_accounts')),[null,'true'])
  assert.ok(urls.some(u=>u.pathname==='/v2/managed_accounts/'+child))
})

test('Telnyx rejects duplicate monetary numbers and an echoed date outside the requested UTC day',async()=>{
  for(const response of [
    () => list([{product:'messaging',date:'2026-11-22',currency:'USD',cost:0}],100),
    () => new Response('{"data":[{"product":"messaging","date":"2026-11-23","currency":"USD","cost":0,"cost":3}],"meta":{"page_number":1,"page_size":100,"total_results":1,"total_pages":1}}',{headers:{'Content-Type':'application/json'}})
  ]){
    const fetcher:typeof fetch=async(input)=>new URL(String(input)).pathname.endsWith('/options')?
      Response.json({data:[{product:'messaging',product_dimensions:['currency','date'],product_metrics:['cost']}]}):response()
    const page=await collectProviderHistory('telnyx',credentials,date,at,fetcher,'usage:')
    assert.equal(page.error,'invalid_response')
    assert.equal(page.observations.length,0)
  }
})

test('Telnyx history withholds incomplete detail, keeps explicit zero, and never assumes currency',async()=>{
  const fetcher:typeof fetch=async(input)=>{
    const u=new URL(String(input))
    if(u.pathname==='/v2/usage_reports/options')return Response.json(options)
    assert.equal(u.searchParams.get('start_date'),'2026-11-23T00:00:00Z')
    assert.equal(u.searchParams.get('end_date'),'2026-11-24T00:00:00Z')
    return list([{product:'messaging',direction:'inbound',cost:1,count:0}],100)
  }
  const first=await collectProviderHistory('telnyx',credentials,date,at,fetcher)
  assert.ok(first.nextCursor)
  const second=await collectProviderHistory('telnyx',credentials,date,at,fetcher,first.nextCursor)
  assert.ok(second.observations.some(x=>x.metricId==='telnyx.daily_product_usage'&&x.value==='0'))
  assert.ok(!second.observations.some(x=>x.metricId==='telnyx.daily_product_cost'))
  const partial=await collectProviderHistory('telnyx',credentials,date,at,async input=>{
    const u=new URL(String(input))
    if(u.pathname==='/v2/usage_reports/options')return Response.json(options)
    return Response.json({data:[{product:'messaging',direction:'inbound',currency:'USD',count:1}],
      meta:{page_number:1,page_size:100,total_pages:2,total_results:101}})
  },first.nextCursor)
  assert.equal(partial.error,'invalid_response')
  assert.equal(partial.observations.length,0)
})

test('Telnyx HTTP transport rejects writes and arbitrary API-key destinations',()=>{
  const m=findProvider('telnyx')!
  const fetcher:typeof fetch=async()=>assert.fail('network')
  for(const options of [
    {path:'/v2/balance',emptyPost:true},{path:'/v2/payments'},{path:'/v2/invoices?download=true'},
    {path:'/v2/balance',origin:'https://example.invalid'}
  ] as const) assert.throws(()=>createProviderHttp(m,{...options,auth:'bearer'},credentials,fetcher),{code:'invalid_manifest'})
})
