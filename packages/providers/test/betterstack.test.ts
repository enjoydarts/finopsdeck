import test from 'node:test'
import assert from 'node:assert/strict'
import {collectProviderPage,collectProviderHistory,findProvider} from '../src/index.ts'
import {createProviderHttp} from '../../plugin-sdk/src/http.ts'
import {betterstackDetails} from '../betterstack/adapter.ts'

const now='2026-12-01T03:00:00.000Z',today='2026-11-30',auth={apiKey:'private-global-token'}
const dims=(name:string,unit:string)=>({name,unit,label:name})
const cost=dims('cost','$')
const products=[{id:'logs',type:'usage_product',attributes:{cost:0.125,default_dimension:'volume',dimensions:[dims('volume','bytes'),cost]}},
  {id:'monitors',type:'usage_product',attributes:{cost:0.5,default_dimension:'count',dimensions:[dims('count','count'),dims('owner','text'),cost]}}]
const price=(id:string,fields:Record<string,unknown>)=>({id,type:'price',attributes:{price:null,currency:'USD',quantity:null,unit:null,period:null,included:null,...fields}})
const prices={data:[price('logs:de',{price:0.05,quantity:1,unit:'GB',period:'month',included:3,included_unit:'day'}),
  price('sre',{included:10,included_unit:'USD'}),price('flat',{price:0,period:'year'}),price('optional',{price:100,in_effect:false}),price('no-price',{})]}
function item(product:string,dimension:string,unit:string,date:string,value:unknown){return {meta:{product,dimension,unit,from:date,to:date,resolution:'day'},
  data:[{id:'114',type:'usage_'+product+'_'+dimension+'_item',attributes:{name:'private label',url:'https://private.example',values:[{date,value,finalized:true}]}}]}}
function fixture(overrides:Record<string,unknown>={},date=today,visits:string[]=[]):typeof fetch {
  const content:Record<string,unknown>={pricing:prices,overview:{meta:{from:date,to:date},data:products},
    'logs/volume':item('logs','volume','bytes',date,10),'logs/cost':item('logs','cost','$',date,0.125),
    'monitors/count':item('monitors','count','count',date,2),'monitors/cost':item('monitors','cost','$',date,0.5),...overrides}
  return async(input,init)=>{
    const url=new URL(String(input));assert.equal(url.origin,'https://betterstack.com');assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+auth.apiKey)
    const path=url.pathname.split('/');const leaf=path.at(-1)!
    const key=leaf==='pricing'?'pricing':leaf==='usage'?'overview':leaf+'/'+url.searchParams.get('dimension');visits.push(key)
    if(key==='pricing')assert.equal(url.search,'');else{assert.equal(url.searchParams.get('from'),date);assert.equal(url.searchParams.get('to'),date)}
    assert.ok(key in content,key);const value=content[key];return value instanceof Response?value.clone():Response.json(value)
  }
}
const collect=(changes?:Record<string,unknown>)=>collectProviderPage('betterstack',auth,now,undefined,fixture(changes))
test('Better Stack keeps a complete unique organization rollup separate from products, price points and finalized usage items',async()=>{
  const p=await collect();assert.equal(p.error,undefined)
  const rows=(k:string)=>p.observations.filter(r=>r.metricId==='betterstack.'+k)
  assert.deepEqual(rows('previous_day_account_cost').map(r=>[r.value,r.currency,r.coverage,r.resourceId,r.completeness,r.reportedDate,r.periodStart,r.periodEnd]),
    [['0.625','USD','account','account','complete',today,undefined,undefined]])
  assert.deepEqual(rows('previous_day_product_cost').map(r=>r.value),['0.125','0.5'])
  assert.deepEqual(rows('previous_day_item_cost').map(r=>r.value),['0.125','0.5'])
  assert.deepEqual(rows('previous_day_log_bytes').map(r=>r.value),['10']);assert.equal(rows('previous_day_log_source_bytes')[0]?.resourceId,'item/logs/volume/bytes/114')
  assert.deepEqual(rows('previous_day_item_quantity').map(r=>[r.value,r.unit]),[['2','count']])
  assert.deepEqual(rows('price_quantity').map(r=>[r.value,r.unit]),[['1','gigabytes']])
  assert.deepEqual(rows('included_quantity').map(r=>[r.value,r.unit]),[['3','days']]);assert.deepEqual(rows('included_spend').map(r=>[r.value,r.currency]),[['10','USD']])
  assert.deepEqual(rows('plan_price').map(r=>r.value),['0.05','0']);assert.doesNotMatch(JSON.stringify(p),/private label|private.example|private-global-token/)
})
test('Better Stack preserves explicit numerical zero and rejects missing or mismatched currency, malformed products and echoes',async()=>{
  const meta={from:today,to:today}, one=products[0]!
  for(const overview of [{meta,data:[one,one]},{meta,data:[{...one,attributes:{...one.attributes,cost:'0'}}]},
    {meta,data:[{...one,attributes:{...one.attributes,cost:null}}]},{meta:{...meta,currency:'EUR'},data:[one]},
    {meta,data:[{...one,attributes:{...one.attributes,dimensions:[dims('cost','count')]}}]},
    {meta,data:[one],pagination:{next:'more'}},{meta:{...meta,to:'2026-12-01'},data:[one]},{meta,data:[{...one,id:'../logs'}]}]){
    const p=await collect({overview});assert.equal(p.error,'invalid_response');assert.ok(!p.observations.some(r=>r.metricId==='betterstack.previous_day_account_cost'))
    assert.ok(p.observations.some(r=>r.metricId==='betterstack.plan_price'))
  }
  const none=await collect({overview:{meta,data:[]},pricing:{data:[]},'logs/volume':{...item('logs','volume','bytes',today,0),data:[]}})
  assert.equal(none.error,undefined);assert.deepEqual(none.observations,[])
  const zero=await collect({overview:{meta,data:[{...one,attributes:{...one.attributes,cost:0}}]}})
  assert.equal(zero.observations.find(r=>r.metricId==='betterstack.previous_day_account_cost')?.value,'0')
})
test('Better Stack confines the credential, withholds incomplete dimensions, and preserves independent sources',async()=>{
  const src=item('monitors','count','count',today,2),r=src.data[0]!
  for(const bad of [{...src,meta:{...src.meta,unit:'bytes'}},{...src,data:[r,r]},
    {...src,data:[{...r,attributes:{values:[{date:today,value:2,finalized:false}]}}]},
    {...src,data:[{...r,attributes:{values:[{date:'2026-12-01',value:2,finalized:true}]}}]},
    Response.json(src,{status:206}),Response.json(src,{headers:{link:'</later>; rel="next"'}})]){
    const p=await collect({'monitors/count':bad});assert.equal(p.error,'invalid_response')
    assert.ok(!p.observations.some(r=>r.metricId.startsWith('betterstack.previous_day_item_')))
    assert.ok(p.observations.some(r=>r.metricId==='betterstack.previous_day_account_cost'))
  }
  const costPayload=item('logs','cost','$',today,6), costRow=costPayload.data[0]!
  for (const inconsistent of [{...costRow,currency:'EUR'},{...costRow,attributes:{...costRow.attributes,currency:'EUR'}}]) {
    const page=await collect({'logs/cost':{...costPayload,data:[inconsistent]}})
    assert.equal(page.sources?.find(s=>s.id==='betterstack-usage-details')?.error,'invalid_response')
    assert.ok(!page.observations.some(r=>r.metricId==='betterstack.previous_day_item_cost'))
    assert.ok(page.observations.some(r=>r.metricId==='betterstack.previous_day_account_cost'))
  }
  const many=Array.from({length:13},(_,i)=>({...products[1]!,id:'p-'+i,attributes:{cost:0,dimensions:[cost],default_dimension:'cost'}}))
  const visits:string[]=[];const page=await collectProviderPage('betterstack',auth,now,undefined,fixture({overview:{meta:{from:today,to:today},data:many}},today,visits))
  assert.equal(page.error,'invalid_response');assert.equal(visits.length,4);assert.ok(page.observations.some(r=>r.metricId==='betterstack.previous_day_account_cost'))
  const http=createProviderHttp(findProvider('betterstack')!,betterstackDetails,auth,async()=>assert.fail('unexpected fetch'),30,now)
  for(const x of ['../hosts/cost','logs/%2fsecret','//other.com','logs/cost?from=other',1])await assert.rejects(http.get(x),{code:'unsupported_cursor'})
})
test('Better Stack retains provider calendar labels for older history and records permission and rate failures',async()=>{
  const day='2025-09-30', visits:string[]=[]
  const p=await collectProviderHistory('betterstack',auth,day,now,fixture({},day,visits))
  assert.equal(p.error,undefined);assert.ok(!visits.includes('pricing'))
  assert.ok(p.observations.every(r=>r.reportedDate===day && !r.periodStart && !r.periodEnd && r.observedAt===now))
  for(const [status,error] of [[401,'unauthorized'],[403,'unauthorized'],[404,'upstream_error'],[422,'upstream_error'],[429,'rate_limited']] as const){
    const page=await collect({overview:new Response(null,{status,headers:{'retry-after':'80'}})})
    assert.ok(page.observations.some(r=>r.metricId==='betterstack.plan_price'));assert.ok(page.sources?.some(s=>s.id==='betterstack-usage-overview' && s.error===error))
    if(status===429)assert.ok(page.retryAt)
  }
})

test('Better Stack uses exact decimal arithmetic and completes twelve discovered reads with at most two in flight',async()=>{
  const base=fixture(), meta={from:today,to:today}
  const list=Array.from({length:12},(_,index)=>({id:'p-'+index,type:'usage_product',attributes:{
    cost:index===0?1.1:0,default_dimension:'cost',dimensions:[cost]}}))
  const raw=JSON.stringify({meta,data:list}).replace('"cost":1.1','"cost":9007199254740993.100000000000000019').replace('"cost":0','"cost":-0.000000000000000001')
  let count=0,active=0,peak=0
  const page=await collectProviderPage('betterstack',auth,now,undefined,async(input,init)=>{
    const url=new URL(String(input));count++
    if(url.pathname==='/api/v2/usage')return new Response(raw,{headers:{'content-type':'application/json'}})
    if(!url.pathname.startsWith('/api/v2/usage/p-'))return base(input,init)
    active++;peak=Math.max(peak,active)
    await new Promise(resolve=>setTimeout(resolve,1))
    active--
    return Response.json(item(url.pathname.split('/').at(-1)!,'cost','$',today,0))
  })
  assert.equal(page.error,undefined);assert.equal(count,16);assert.equal(peak,2)
  assert.equal(page.observations.find(r=>r.metricId==='betterstack.previous_day_account_cost')?.value,'9007199254740993.100000000000000018')
  assert.equal(page.observations.filter(r=>r.metricId==='betterstack.previous_day_item_cost').length,12)
})
