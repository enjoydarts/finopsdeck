import {test} from 'node:test'
import assert from 'node:assert/strict'
import {collectProviderPage,findProvider,providerHistoryCadence} from '../src/index.ts'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'

const org='80548b45-e18d-4cab-adef-e10a8406de4a',other='e1ab1204-e638-4fd8-85a4-34dd95013cdc'
const id=(i:number)=>'ba1167be-2f76-11e9-9dfb-'+String(i).padStart(12,'0')
const asOf='2026-12-01T12:00:00.000Z'
const credentials={apiKey:'fixture',organizationId:org}
const info={grid:'A',annual_balance:120,outstanding_amount:4.5,prepaid_monthly_invoice:false,
  prepaid:{amount:0,currency:'USD',warning_threshold:10,created_at:'2020-01-01T00:00:00Z',updated_at:'2026-11-30T10:00:00Z'}}
const domains=(rows:unknown[],filtered=rows.length,headers:Record<string,string>={})=>Response.json(rows,{headers:{
  'Filtered-Count':String(filtered),'Total-Count':String(filtered+3),...headers}})
const domain=(i:number)=>({id:id(i),sharing_id:org,autorenew:i%2===0,dates:{registry_ends_at:'2026-12-03T12:00:00Z'},domain_owner:'Private Name',fqdn:'private.example'})
const read=(respond:(url:URL)=>Response,creds:Record<string,string>=credentials,clock?:()=>string)=>collectProviderPage('gandi',creds,asOf,undefined,async(input,init)=>{
  const url=new URL(String(input))
  assert.equal(url.origin,'https://api.gandi.net')
  assert.equal(init?.method,'GET')
  assert.equal(init.redirect,'manual')
  assert.equal(new Headers(init.headers).get('authorization'),'Bearer fixture')
  return respond(url)
},clock)
test('Gandi resolves one PAT organization without retaining private metadata and separates rolling purchases from prepaid funds',async()=>{
  const paths:string[]=[]
  const p=await read(url=>{
    paths.push(url.pathname)
    if(url.pathname==='/v5/organization/organizations')return Response.json([{id:org,name:'Private Name',email:'private@example.test'}])
    if(url.pathname==='/v5/billing/info/'+org)return Response.json(info)
    assert.equal(url.searchParams.get('sharing_id'),org)
    return domains([domain(0),domain(1)])
  },{apiKey:'fixture',billingCurrency:'EUR'})
  assert.equal(p.error,undefined)
  assert.equal(paths.length,3)
  const point=(key:string)=>p.observations.find(o=>o.metricId==='gandi.'+key)
  assert.deepEqual([point('account_balance')?.value,point('account_balance')?.currency,point('account_balance')?.providerUpdatedAt],['0','USD','2026-11-30T10:00:00.000Z'])
  assert.deepEqual([point('rolling_12_month_purchases')?.value,point('rolling_12_month_purchases')?.currency,point('rolling_12_month_purchases')?.periodStart],['120','EUR',undefined])
  assert.deepEqual([point('uninvoiced_term_orders')?.kind,point('uninvoiced_term_orders')?.value],['gauge','4.5'])
  assert.equal(point('prepaid_monthly_invoice')?.value,'0')
  assert.equal(point('price_grid')?.resourceId,'organization/'+org+'/grid/A')
  assert.equal(point('domain_count')?.value,'2')
  assert.equal(point('domain_count')?.completeness,'unknown')
  assert.equal(point('domain_autorenew_count')?.value,'1')
  assert.equal(point('domain_days_until_registry_expiry')?.value,'2')
  assert.deepEqual(p.resources?.map(r=>r.id),[0,1].map(i=>'organization/'+org+'/domain/'+id(i)))
  assert.ok(!JSON.stringify(p).includes('private'))
  assert.equal(providerHistoryCadence('gandi'),undefined)
})

test('Gandi keeps native balances and inventory independent of denied reads or optional currency',async()=>{
  for(const deny of ['billing','domain']){
    const p=await read(url=>url.pathname.startsWith('/v5/'+deny+'/')?new Response(null,{status:403}):
      url.pathname.includes('billing')?Response.json(info):domains([]))
    assert.ok(p.sources?.some(s=>s.status==='unavailable'&&s.error==='unauthorized'))
    assert.ok(p.observations.some(o=>o.metricId==='gandi.'+(deny==='domain'?'account_balance':'domain_count')))
    assert.deepEqual(p.resources,deny==='domain'?undefined:[])
    assert.ok(!p.observations.some(o=>o.metricId.endsWith('purchases')||o.metricId.endsWith('orders')))
  }
})

test('Gandi reads lossless major-unit numbers and uses the receipt clock for prepaid and expiry snapshots',async()=>{
  const receipt='2026-12-02T12:00:00.000Z'
  const p=await read(url=>url.pathname.includes('billing')?new Response(
    '{"grid":"C","annual_balance":9007199254740993.500001,"outstanding_amount":-0.01,"prepaid":{"amount":-0.009,"currency":"GBP","updated_at":"2026-12-02T01:12:13Z"}}',
    {headers:{'content-type':'application/json'}}):domains([domain(0)]),{...credentials,billingCurrency:'CHF'},()=>receipt)
  const get=(key:string)=>p.observations.find(o=>o.metricId==='gandi.'+key)
  assert.equal(get('rolling_12_month_purchases')?.value,'9007199254740993.500001')
  assert.equal(get('uninvoiced_term_orders')?.value,'-0.01')
  assert.equal(get('account_balance')?.value,'-0.009')
  assert.equal(get('domain_days_until_registry_expiry')?.value,'1')
  assert.equal(get('domain_days_until_registry_expiry')?.observedAt,receipt)
})

test('Gandi accepts exactly eight complete counted domain pages and preserves retry evidence on a rate-limited inventory',async()=>{
  let requests=0
  const p=await read(url=>{
    requests++
    if(url.pathname.includes('billing'))return Response.json(info)
    const page=Number(url.searchParams.get('page'))
    return domains(Array.from({length:50},(_,i)=>domain((page-1)*50+i)),400)
  })
  assert.equal(requests,9)
  assert.equal(p.resources?.length,400)
  const limited=await read(url=>url.pathname.includes('billing')?Response.json(info):new Response(null,{status:429,headers:{'retry-after':'120'}}))
  assert.equal(limited.error,'rate_limited')
  assert.ok(limited.retryAt)
  assert.equal(limited.resources,undefined)
  assert.ok(!limited.refreshMetricIds?.includes('gandi.domain_count'))
})

test('Gandi scopes pagination by filtered count and rejects mismatched, duplicate and partial portfolio results',async()=>{
  for(const problem of ['good','ambiguous-link','changed-count','other-org','duplicate','missing-count','over-budget','short','partial']){
    let pages=0
    const p=await read(url=>{
      if(url.pathname.includes('billing'))return Response.json(info)
      pages++
      assert.equal(url.searchParams.get('per_page'),'50')
      assert.equal(url.searchParams.get('sort_by'),'fqdn')
      assert.equal(url.searchParams.get('page'),String(pages))
      if(problem==='missing-count')return Response.json([])
      if(problem==='partial')return new Response('[]',{status:206,headers:{'content-type':'application/json'}})
      if(problem==='over-budget')return domains([],401)
      if(pages===1){
        const next=new URL(url);next.searchParams.set('page','2')
        if(problem==='ambiguous-link')next.searchParams.set('sharing_id',other)
        return domains(Array.from({length:problem==='short'?1:50},(_,i)=>domain(i)),51,{Link:'<'+next+'>; rel="next"'})
      }
      return domains([{...domain(problem==='duplicate'?0:50),sharing_id:problem==='other-org'?other:org}],problem==='changed-count'?52:51)
    })
    if(problem==='good')assert.equal(p.observations.find(o=>o.metricId==='gandi.domain_count')?.value,'51')
    else {
      assert.equal(p.sources?.find(s=>s.id==='gandi-domain-inventory')?.error,'invalid_response',problem)
      assert.ok(!p.observations.some(o=>o.metricId.startsWith('gandi.domain_')),problem)
    }
    assert.ok(p.observations.some(o=>o.metricId==='gandi.account_balance'))
  }
})

test('Gandi rejects ambiguous discovered billing identity, contradictory success envelopes, dates and unauthorized routes',async()=>{
  for(const orgs of [[{id:org},{id:other}],[{id:org},{id:org}]]){
    let calls=0
    await assert.rejects(read(()=>{calls++;return Response.json(orgs)},{apiKey:'fixture'}),{code:'invalid_response'})
    assert.equal(calls,1)
  }
  for(const body of [{...info,message:'partial',code:500},{...info,prepaid:{...info.prepaid,updated_at:'2027-01-01T00:00:00Z'}},
    {...info,annual_balance:'99'},{...info,prepaid_monthly_invoice:'false'}]){
    const p=await read(url=>url.pathname.includes('billing')?Response.json(body):domains([]),{...credentials,billingCurrency:'EUR'})
    assert.equal(p.sources?.find(s=>s.id==='gandi-billing-info')?.error,'invalid_response')
    assert.equal(p.observations.find(o=>o.metricId==='gandi.domain_count')?.value,'0')
  }
  assert.throws(()=>createProviderHttp(findProvider('gandi')!,{auth:'bearer',path:'/v5/domain/contacts'},credentials,async()=>assert.fail()),
    {code:'invalid_manifest'})
})

test('Gandi does not refresh old balances or domain inventory from explicitly incomplete responses',async()=>{
  for(const marker of [{incomplete:true},{is_complete:false},{meta:{is_truncated:true}}]){
    const billing=await read(url=>url.pathname.includes('billing')?Response.json({...info,...marker,prepaid:null}):domains([]),
      {...credentials,billingCurrency:'EUR'})
    assert.equal(billing.sources?.find(s=>s.id==='gandi-billing-info')?.error,'invalid_response')
    assert.ok(!billing.refreshMetricIds?.includes('gandi.account_balance'))
    assert.ok(!billing.observations.some(point=>point.unit==='money'))
    assert.deepEqual(billing.resources,[])
    const portfolio=await read(url=>url.pathname.includes('billing')?Response.json(info):domains([{...domain(0),...marker}]))
    assert.equal(portfolio.sources?.find(s=>s.id==='gandi-domain-inventory')?.error,'invalid_response')
    assert.ok(!portfolio.refreshMetricIds?.includes('gandi.domain_count'))
    assert.ok(portfolio.observations.some(point=>point.metricId==='gandi.account_balance'))
    assert.equal(portfolio.resources,undefined)
  }
})
