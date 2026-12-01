import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectProviderHistory,collectProviderPage} from '../src/index.ts'
const at='2026-12-01T15:00:00Z',day='2026-11-30',credentials={apiKey:'test-dynadot-read'}
const headers={ResponseCode:0,Status:'success'}
const active={Name:'hidden.example',Status:'active',Expiration:String(Date.parse('2026-12-21T15:00:00Z')),Locked:'yes',Hold:'no',Disabled:'no',Whois:{private:'hidden@example.invalid'},Note:'secret fixture note'}
const moved={Name:'moved.example',Status:'moved'}
const order={OrderId:'321',SubmittedDate:'2026/11/30',Currency:'USD',PaymentMethod:'Account Balance',TotalCost:'$10.25',TotalPaid:'$0.00',Status:'Submitted',ItemList:[{ItemType:'Domain Registration',Name:active.Name,Cost:'10.25'}]}
function report(orderRows:unknown[]){return {OrderListResponse:{...headers,OrderList:orderRows}}}
function inventory(rows:unknown[]){return {ListDomainInfoResponse:{...headers,MainDomains:rows}}}
function fixture(changes:Record<string,unknown>={},calls:string[]=[]):typeof fetch{return async (input,init)=>{
 const u=new URL(String(input)),command=u.searchParams.get('command')!;calls.push(command);assert.equal(u.origin,'https://api.dynadot.com');assert.equal(u.pathname,'/api3.json');assert.equal(u.searchParams.get('key'),credentials.apiKey)
 assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual');assert.equal(new Headers(init?.headers).get('authorization'),null)
 const defaults:Record<string,unknown>={get_account_balance:{GetAccountBalanceResponse:{...headers,BalanceList:[{Currency:'EUR',Amount:'0'},{Currency:'USD',Amount:'32.1234567801'}]}},
 tld_price:{TldPriceResponse:{...headers,PriceLevel:'Regular Pricing',Currency:'CAD',TldPrice:[{Tld:'com',Price:{Unit:'(Price/1 year)',Renew:'5.99'}}]}},
 order_list:report([order]),list_domain:inventory(u.searchParams.has('page_index')&&u.searchParams.get('page_index')!=='1'?[]:[active,moved])}
 if(command==='order_list'){assert.equal(u.searchParams.get('start_date'),'2026/11/29');assert.equal(u.searchParams.get('end_date'),'2026/12/01');assert.equal(u.searchParams.get('search_by'),'date_range');assert.equal(u.searchParams.has('payment_method'),false)}
 if(command==='list_domain'){assert.equal(u.searchParams.get('count_per_page'),'50');assert.equal(u.searchParams.get('sort'),'NameAsc')}
 const payload=changes[command]??defaults[command];assert.notEqual(payload,undefined,command);return payload instanceof Response?payload:Response.json(payload)
}}
test('Dynadot reports per-currency balances, native submitted order amounts and authenticated inventory without exposing domain or contact data',async()=>{
 const p=await collectProviderPage('dynadot',credentials,at,undefined,fixture());assert.equal(p.error,undefined)
 const find=(key:string,id?:string)=>p.observations.find(o=>o.metricId==='dynadot.'+key&&(!id||o.resourceId===id))
 assert.deepEqual(p.observations.filter(o=>o.metricId==='dynadot.account_balance').map(o=>[o.value,o.currency]),[['0','EUR'],['32.1234567801','USD']])
 assert.deepEqual([find('order_reported_total','order/321')?.value,find('order_reported_paid','order/321')?.value,find('order_reported_total')?.currency,find('order_reported_total')?.reportedDate],['10.25','0','USD',day])
 assert.equal(find('order_reported_total')?.periodStart,undefined);assert.ok(!p.observations.some(o=>o.kind==='cost'))
 assert.equal(find('active_domains')?.value,'1');assert.equal(find('moved_domains')?.value,'1');assert.equal(find('domain_days_to_expiry')?.value,'20');assert.equal(find('price_level','pricing/regular')?.value,'1')
 assert.ok(!JSON.stringify(p).includes('hidden.example'));assert.ok(!JSON.stringify(p).includes('secret fixture'));assert.ok(!JSON.stringify(p).includes(credentials.apiKey))
})
test('Dynadot history reads only same-date native orders, separates active order economics from currency ambiguity and never infers daily spend',async()=>{
 const calls:string[]=[],p=await collectProviderHistory('dynadot',credentials,day,at,fixture({order_list:report([order,{...order,OrderId:'322',Currency:'EUR',TotalCost:'$1.25'}])},calls))
 assert.deepEqual(calls,['order_list']);assert.ok(p.observations.some(o=>o.metricId==='dynadot.order_reported_total'&&o.resourceId==='order/321'));assert.ok(!p.observations.some(o=>o.unit==='money'&&o.resourceId==='order/322'))
 assert.ok(p.observations.some(o=>o.resourceId==='order/322/status/submitted'));assert.equal(p.sources?.find(s=>s.id==='dynadot-order-amounts')?.status,'unavailable');assert.ok(p.observations.every(o=>o.reportedDate===day&&o.kind!=='cost'))
 const empty=await collectProviderHistory('dynadot',credentials,day,at,fixture({order_list:report([])}));assert.equal(empty.observations.length,0)
 await assert.rejects(collectProviderHistory('dynadot',credentials,day,'2026-12-01T05:00:00Z',fixture()),{code:'invalid_timestamp'})
})
test('Dynadot rejects duplicate or wrong-date order rows and body-level errors without leaking vendor messages',async()=>{
 for(const rows of [[order,order],[{...order,SubmittedDate:'2026/11/28'}]])await assert.rejects(collectProviderHistory('dynadot',credentials,day,at,fixture({order_list:report(rows)})),{code:'invalid_response'})
 await assert.rejects(collectProviderHistory('dynadot',credentials,day,at,fixture({order_list:{OrderListResponse:{ResponseCode:-1,Status:'error',Error:credentials.apiKey}}})),e=>e instanceof Error&&!String(e).includes(credentials.apiKey))
})
test('Dynadot preserves account balances when domain or order envelopes are truncated and never publishes partial membership',async()=>{
 const p=await collectProviderPage('dynadot',credentials,at,undefined,fixture({list_domain:{ListDomainInfoResponse:{...headers,MainDomains:[],next_page:2}},order_list:report([order,order])}))
 assert.equal(p.error,'invalid_response');assert.equal(p.resources,undefined);assert.ok(!p.refreshMetricIds?.includes('dynadot.active_domains'))
 assert.ok(!p.observations.some(o=>o.resourceId.startsWith('order/')));assert.ok(p.observations.some(o=>o.metricId==='dynadot.account_balance'))
})
test('Dynadot precise local date selection keeps only submitted rows on the selected date and separates currency fields',async()=>{
 const p=await collectProviderHistory('dynadot',credentials,day,at,fixture({order_list:report([
  {...order,OrderId:'320',SubmittedDate:'2026/11/29'}, {...order,OrderId:'323',SubmittedDate:'2026/12/01'},
  {...order,Currency:'EUR',TotalCost:'EUR 0.000001',TotalPaid:'€0.00',Status:'Completed'}])}))
 assert.equal(p.error,undefined);assert.ok(p.observations.every(o=>o.resourceId.startsWith('order/321')&&o.reportedDate===day));assert.ok(p.observations.filter(o=>o.unit==='money').every(o=>o.currency==='EUR'))
 assert.equal(p.observations.find(o=>o.metricId==='dynadot.order_reported_total')?.value,'0.000001');assert.ok(!p.observations.some(o=>o.costEvidence))
})
test('Dynadot accepts zero-based pagination only after verifying the default first row set and following a genuine terminal page',async()=>{
 const visited:(string|null)[]=[]
 const f:typeof fetch=async(input,init)=>{const u=new URL(String(input));if(u.searchParams.get('command')!=='list_domain')return fixture()(input,init)
  const index=u.searchParams.get('page_index');visited.push(index);return Response.json(inventory(index==='1'?[moved]:index==='2'?[]:[active]))}
 const p=await collectProviderPage('dynadot',credentials,at,undefined,f);assert.deepEqual(visited,[null,'1','0','2']);assert.equal(p.resources?.length,1);assert.deepEqual(p.completedResourcePrefixes,['domain/']);assert.equal(p.error,undefined)
})
test('Dynadot does not retire a potentially owned domain recorded under an undocumented status',async()=>{
 const f:typeof fetch=async(input,init)=>{const u=new URL(String(input));return u.searchParams.get('command')==='list_domain'?Response.json(inventory(u.searchParams.get('page_index')==='2'?[]:[{...active,Status:'ownership pending'}])):fixture()(input,init)}
 const p=await collectProviderPage('dynadot',credentials,at,undefined,f)
 assert.equal(p.error,'invalid_response');assert.equal(p.completedResourcePrefixes,undefined);assert.ok(!p.observations.some(o=>o.metricId==='dynadot.active_domains'))
})
test('Dynadot preserves signed reported decimals and explicit zero in the order document without recognizing a refund',async()=>{
 const p=await collectProviderHistory('dynadot',credentials,day,at,fixture({order_list:report([{...order,TotalPaid:'-$0.000003',TotalCost:'0'}])}))
 assert.deepEqual(p.observations.filter(o=>o.unit==='money').map(o=>[o.value,o.kind,o.currency]),[['0','gauge','USD'],['-0.000003','gauge','USD']])
})
