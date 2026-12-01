import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createProviderHttp,type Endpoint,type Manifest} from '../src/index.ts'

function provider(id:string,origin:string):Manifest{
  return {id,name:id,version:'1.0.0',sdkVersion:'1',category:'platform',docsUrl:origin,
    verification:'fixture_tested',synthetic:false,capabilities:['balance'],allowedOrigins:[origin],
    fields:[{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true}],connections:[],jobs:[],metrics:[]}
}
const namesilo=provider('namesilo','https://www.namesilo.com')
const dynadot=provider('dynadot','https://api.dynadot.com')
const credentials={apiKey:'fixture&key+scope'}
const day='2026-03-01'

test('registrar queries only use reviewed routes, preserve the query credential and bind native date filters',async()=>{
  const requests:URL[]=[]
  const fetcher:typeof fetch=async(input,init)=>{
    requests.push(new URL(String(input)))
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.credentials,'omit')
    assert.equal(init?.body,undefined)
    assert.equal(new Headers(init?.headers).get('authorization'),null)
    return Response.json({})
  }
  const calls:[Manifest,Endpoint][]=[
    [namesilo,{auth:'namesilo-report-read',path:'/apibatch/listOrders',nameSiloDate:day}],
    [namesilo,{auth:'namesilo-report-read',path:'/apibatch/orderDetails',nameSiloOrderId:'123'}],
    [namesilo,{auth:'namesilo-report-read',path:'/apibatch/listDomains',nameSiloPage:1}],
    [namesilo,{auth:'namesilo-report-read',path:'/apibatch/countExpiringDomains'}],
    [dynadot,{auth:'dynadot-report-read',path:'/api3.json?command=order_list',dynadotDate:day}],
    [dynadot,{auth:'dynadot-report-read',path:'/api3.json?command=list_domain',dynadotPage:0}],
    [dynadot,{auth:'dynadot-report-read',path:'/api3.json?command=tld_price'}]
  ]
  for(const [manifest,endpoint] of calls){
    const client=createProviderHttp(manifest,endpoint,credentials,fetcher)
    await assert.rejects(client.get('malicious'),{code:'unsupported_cursor'})
    await client.get()
    await assert.rejects(client.get(),{code:'unsupported_cursor'})
  }
  const base={version:'1',type:'json',key:credentials.apiKey}
  assert.deepEqual(requests.map(url=>[url.origin,url.pathname,Object.fromEntries(url.searchParams)]),[
    [namesilo.allowedOrigins[0],'/apibatch/listOrders',{...base,date_from:'2026-02-28 23:59:59',date_to:'2026-03-02 00:00:00'}],
    [namesilo.allowedOrigins[0],'/apibatch/orderDetails',{...base,order_number:'123'}],
    [namesilo.allowedOrigins[0],'/apibatch/listDomains',{...base,page:'1',pageSize:'100'}],
    [namesilo.allowedOrigins[0],'/apibatch/countExpiringDomains',{...base,daysCount:'100'}],
    [dynadot.allowedOrigins[0],'/api3.json',{command:'order_list',search_by:'date_range',start_date:'2026/02/28',end_date:'2026/03/02',key:credentials.apiKey}],
    [dynadot.allowedOrigins[0],'/api3.json',{command:'list_domain',page_index:'0',count_per_page:'50',sort:'NameAsc',key:credentials.apiKey}],
    [dynadot.allowedOrigins[0],'/api3.json',{command:'tld_price',count_per_page:'1',sort:'NameAsc',key:credentials.apiKey}]
  ])
})

test('registrar keys cannot escape the fixed read allowlists and unsafe header signals are refused',async()=>{
  const forbidden:[Manifest,Endpoint][]=[
    [namesilo,{auth:'account-query-key',path:'/api/getAccountBalance?version=1&type=json'}],
    [namesilo,{auth:'namesilo-report-read',path:'/apibatch/registerDomain'}],
    [namesilo,{auth:'namesilo-report-read',path:'/apibatch/orderDetails',nameSiloOrderId:'123&op=delete'}],
    [namesilo,{auth:'namesilo-report-read',path:'/apibatch/listOrders',nameSiloDate:'2026-02-29'}],
    [namesilo,{auth:'namesilo-report-read',path:'/apibatch/listDomains',nameSiloPage:0}],
    [dynadot,{auth:'dynadot-report-read',path:'/api3.json?command=register'}],
    [dynadot,{auth:'dynadot-report-read',path:'/api3.json?command=get_account_balance',origin:'https://example.invalid'}],
    [dynadot,{auth:'dynadot-report-read',path:'/api3.json?command=order_list',dynadotDate:day,emptyPost:true}],
    [dynadot,{auth:'dynadot-report-read',path:'/api3.json?command=order_list',dynadotDate:day,nameSiloDate:day}]
  ]
  for(const [manifest,endpoint] of forbidden)assert.throws(()=>createProviderHttp(manifest,endpoint,credentials,async()=>assert.fail('key escaped')),
    {code:'invalid_manifest'})
  for(const response of [Response.json({},{status:206}),Response.json({},{headers:{'x-next-page':'1'}}),
    new Response('{"reply":{},"reply":{}}',{headers:{'content-type':'application/json'}}),
    new Response(null,{status:301,headers:{location:'https://example.invalid'}})]){
    const http=createProviderHttp(namesilo,{auth:'namesilo-report-read',path:'/apibatch/getAccountBalance'},credentials,async()=>response)
    await assert.rejects(http.get(),{code:response.status===301?'upstream_error':'invalid_response'})
  }
})
