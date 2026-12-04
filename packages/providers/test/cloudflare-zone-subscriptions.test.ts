import assert from 'node:assert/strict'
import {test} from 'node:test'
import {maxResponseBytes} from '../../plugin-sdk/src/index.ts'
import {
  cloudflareZonePageLimit, readCloudflareAccountSubscription, readCloudflareZone,
  readCloudflareZones, readCloudflareZoneSubscription
} from '../cloudflare/zone-subscriptions.ts'
import {findProvider} from '../src/catalog.ts'

const manifest = findProvider('cloudflare')!
const accountId = 'a'.repeat(32)
const zoneId = 'b'.repeat(32)
const subscriptionId = '506e3185e9c882d175a2d0cb0093d9f2'
const credentials = {accountId,apiKey:'fixture-token',databaseId:'old-connection'}
const api = 'https://api.cloudflare.com/client/v4'
const zone = {
  id:zoneId, name:'example.com', status:'active', type:'full',
  account:{id:accountId,name:'Private Account'}, owner:{id:'private-owner'}, name_servers:['private.example.com']
}
const visibleZone = {id:zoneId,name:'example.com',status:'active',type:'full'}
const subscription = {
  id:subscriptionId,currency:'USD',frequency:'monthly',state:'Paid',price:20,
  current_period_start:'2026-11-11T12:20:00+02:00',current_period_end:'2026-12-11T12:20:00+02:00',
  rate_plan:{
    id:'business',currency:'USD',externally_managed:false,is_contract:true,
    public_name:'Private plan name',scope:'zone',sets:['private-component']
  },
  unrelated:'Private invoice evidence'
}
const visibleSubscription = {
  id:subscriptionId,plan:'business',state:'Paid',frequency:'monthly',
  periodStart:'2026-11-11T10:20:00.000Z',periodEnd:'2026-12-11T10:20:00.000Z',
  currency:'USD',amount:'20',externallyManaged:false,isContract:true
}

function success(result:unknown, info?:unknown) {
  return Response.json({success:true,errors:[],messages:[],result,...(info !== undefined && {result_info:info})})
}

function responseWithPrice(price:string) {
  return new Response(JSON.stringify({success:true,errors:[],messages:[],result:{...subscription,price:'PRICE'}})
    .replace('"PRICE"',price),{headers:{'content-type':'application/json'}})
}

function get(expected:string, response:Response):typeof fetch {
  return async (input,init) => {
    assert.equal(String(input),api + expected)
    assert.equal(init?.method,'GET')
    assert.equal(init?.body,undefined)
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.cache,'no-store')
    assert.equal(init?.credentials,'omit')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-token')
    return response
  }
}

function list(rows:unknown[], page = 1, info?:unknown) {
  return readCloudflareZones(manifest,credentials,page,async () => success(rows,info))
}

function zoneSubscription(response:Response) {
  return readCloudflareZoneSubscription(manifest,credentials,zoneId,async () => response)
}

function accountSubscription(response:Response) {
  return readCloudflareAccountSubscription(manifest,credentials,subscriptionId,async () => response)
}

test('zone inventory requests the connected account and includes every documented zone type',async () => {
  const rows = [
    zone,
    {...zone,id:'c'.repeat(32),name:'internal',type:'internal',status:'initializing'},
    {...zone,id:'d'.repeat(32),name:'partial.example.com',type:'partial',status:'pending'},
    {...zone,id:'e'.repeat(32),name:'secondary.example.com',type:'secondary',status:'moved'}
  ]
  const result = await readCloudflareZones(manifest,credentials,2,async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin + url.pathname,api + '/zones')
    assert.equal([...url.searchParams].length,6)
    assert.deepEqual(Object.fromEntries(url.searchParams),{
      'account.id':accountId,page:'2',per_page:'50',order:'name',direction:'asc',type:'full,partial,secondary,internal'
    })
    return get('/zones' + url.search,success(rows,{page:2,per_page:50,count:4,total_pages:3,total_count:2000}))(input,init)
  })
  assert.deepEqual(result,{hasNext:true,rows:[
    visibleZone,
    {id:'c'.repeat(32),name:'internal',type:'internal',status:'initializing'},
    {id:'d'.repeat(32),name:'partial.example.com',type:'partial',status:'pending'},
    {id:'e'.repeat(32),name:'secondary.example.com',type:'secondary',status:'moved'}
  ]})
})

test('zone pagination uses scoped total pages or falls back to a full page within runtime bounds',async () => {
  const rows = Array.from({length:50},(_,index) => ({...zone,id:index.toString(16).padStart(32,'0')}))
  assert.equal((await list(rows)).hasNext,true)
  assert.equal((await list(rows,2,{total_pages:2,total_count:1200})).hasNext,false)
  assert.equal((await list([zone],1,{total_count:1200})).hasNext,false)
  assert.deepEqual(await list([],1,{page:1,count:0,total_pages:0,total_count:2000}),{hasNext:false,rows:[]})
  assert.equal((await list(rows,cloudflareZonePageLimit)).hasNext,false)
  assert.deepEqual(await list([],2,{page:2,count:0,total_pages:1}),{hasNext:false,rows:[]})
})

test('zone inventory rejects invalid page inputs before sending credentials',async () => {
  for (const page of [0,-1,1.25,Infinity,NaN,cloudflareZonePageLimit + 1]) {
    await assert.rejects(readCloudflareZones(manifest,credentials,page,async () => {
      assert.fail('Unexpected upstream request')
    }),{code:'unsupported_cursor'})
  }
})

test('zone inventory rejects inconsistent metadata, duplicate IDs and out-of-account results',async () => {
  for (const info of [
    null,{page:2},{count:0},{per_page:4},{per_page:51},{total_pages:0},
    {total_pages:-1},{total_pages:'1'},{total_pages:1.5},{total_count:9007199254740992}
  ]) {
    await assert.rejects(list([zone],1,info),{code:'invalid_response'},JSON.stringify(info))
  }
  await assert.rejects(list([],1,{total_pages:2}),{code:'invalid_response'})
  await assert.rejects(list([zone,zone]),{code:'invalid_response'})
  await assert.rejects(list([zone,{...zone,account:{id:'c'.repeat(32)}}]),{code:'invalid_response'})
  await assert.rejects(list([{...zone,account:{name:'No confirmed account'}}]),{code:'invalid_response'})
  await assert.rejects(list(Array.from({length:51},(_,index) => ({
    ...zone,id:index.toString(16).padStart(32,'0')
  }))),{code:'invalid_response'})
})

test('zone details must return the exact zone and account IDs and a safe DNS name',async () => {
  const result = await readCloudflareZone(manifest,credentials,zoneId,get('/zones/' + zoneId,success(zone)))
  assert.deepEqual(result,visibleZone)
  const longestName = [...Array<string>(3).fill('a'.repeat(63)),'b'.repeat(61)].join('.')
  for (const fields of [{id:'c'.repeat(32)},{account:{id:'c'.repeat(32)}},{account:null},
    {name:'https://example.com'},{name:'a..example.com'},{name:'-example.com'},{name:'a'.repeat(64) + '.com'},
    {name:longestName + 'b'}]) {
    await assert.rejects(readCloudflareZone(manifest,credentials,zoneId,async () => success({...zone,...fields})),
      {code:'invalid_response'})
  }
  assert.deepEqual(await list([{...zone,name:'xn--bcher-kva.example',status:'future',type:'future'}]),{
    hasNext:false,rows:[{...visibleZone,name:'xn--bcher-kva.example',status:null,type:null}]
  })
  assert.deepEqual(await list([{...zone,name:longestName}]),{hasNext:false,rows:[{...visibleZone,name:longestName}]})
})

test('zone subscription returns only documented fields and preserves the exact USD decimal and explicit zero',async () => {
  const exact = await readCloudflareZoneSubscription(manifest,credentials,zoneId,
    get('/zones/' + zoneId + '/subscription',responseWithPrice('9007199254740993.0000000000000000123')))
  assert.deepEqual(exact,{...visibleSubscription,amount:'9007199254740993.0000000000000000123'})
  assert.deepEqual(await zoneSubscription(responseWithPrice('0.00')),{...visibleSubscription,amount:'0'})
  assert.deepEqual(await zoneSubscription(responseWithPrice('1.23456789e-9')),{...visibleSubscription,amount:'0.00000000123456789'})
})

test('zone subscription preserves optional flags and filters inconsistent currency and periods',async () => {
  const blank = {
    id:null,plan:null,state:null,frequency:null,periodStart:null,periodEnd:null,
    currency:null,amount:null,externallyManaged:null,isContract:null
  }
  assert.deepEqual(await zoneSubscription(success({})),blank)
  assert.deepEqual(await zoneSubscription(success({price:0,frequency:'not-applicable',rate_plan:{externally_managed:true,is_contract:false}})),
    {...blank,currency:'USD',amount:'0',frequency:'not-applicable',externallyManaged:true,isContract:false})
  for (const changes of [{currency:'EUR'},{currency:null},{rate_plan:{currency:'JPY'}},{rate_plan:[]},{price:'20'}]) {
    const result = await zoneSubscription(success({...subscription,...changes}))
    assert.equal(result?.amount,null)
    assert.equal(result?.currency,null)
  }
  for (const current_period_end of ['2026-10-11T12:20:00+02:00','2026-11-11T10:20:00Z']) {
    const result = await zoneSubscription(success({...subscription,current_period_end}))
    assert.equal(result?.periodStart,null)
    assert.equal(result?.periodEnd,null)
  }
  const invalid = await zoneSubscription(success({...subscription,id:'a'.repeat(33),state:'Other',frequency:'daily',
    current_period_end:'2026-11-31T12:20:00Z',rate_plan:{id:'https://private.invalid',externally_managed:'false',is_contract:2}}))
  assert.deepEqual(invalid,{...blank,amount:'20',currency:'USD',periodStart:'2026-11-11T10:20:00.000Z'})
})

test('zone subscription recognizes only a bounded failure envelope for HTTP 404 with numeric code 1207',async () => {
  const envelope = {success:false,errors:[{code:1207,message:'Subscription not found'}],messages:[],result:null}
  assert.equal(await zoneSubscription(Response.json(envelope,{status:404})),null)
  for (const malformed of [
    {...envelope,success:true},{...envelope,errors:[{code:1207}]},{...envelope,messages:'invalid'},
    {...envelope,messages:[null]},{...envelope,errors:[{...envelope.errors[0],source:{pointer:8}}]},
    {...envelope,errors:[{code:'1207',message:'Wrong type'}]},{...envelope,errors:[{code:1003,message:'Denied'}]},
    {...envelope,errors:[...envelope.errors,{code:1003,message:'Denied'}]},{...envelope,result:{}}
  ]) {
    await assert.rejects(zoneSubscription(Response.json(malformed,{status:404})),{code:'upstream_error',httpStatus:404})
  }
  const duplicate = new Response('{"success":false,"errors":[{"code":1003,"code":1207,"message":"fixture-token"}]}',
    {status:404,headers:{'content-type':'application/json'}})
  await assert.rejects(zoneSubscription(duplicate),{code:'invalid_response'})
  await assert.rejects(zoneSubscription(Response.json({
    ...envelope,errors:[{code:1207,message:'x'.repeat(maxResponseBytes)}]
  },{status:404})),{code:'response_too_large'})
  await assert.rejects(zoneSubscription(Response.json(envelope,{status:200})),{code:'invalid_response'})
  await assert.rejects(zoneSubscription(Response.json(envelope,{status:403})),{code:'unauthorized',httpStatus:403})
})

test('account reconciliation uses the connected account and only accepts the exact subscription identifier',async () => {
  const result = await readCloudflareAccountSubscription(manifest,credentials,subscriptionId,
    get('/accounts/' + accountId + '/subscriptions/' + subscriptionId,success(subscription)))
  assert.deepEqual(result,visibleSubscription)
  assert.equal(await accountSubscription(new Response(null,{status:404})),null)
  await assert.rejects(accountSubscription(new Response(null,{status:401})),{code:'unauthorized',httpStatus:401})
  for (const id of [undefined,'sub-2',subscriptionId.toUpperCase()]) {
    await assert.rejects(accountSubscription(success({...subscription,id})),{code:'invalid_response'})
  }
})

test('zone billing reads reject unsafe path identifiers and a substituted connection origin',async () => {
  const never:typeof fetch = async () => assert.fail('Unexpected upstream request')
  for (const id of ['../subscription',zoneId + '?page=1','x'.repeat(33)]) {
    await assert.rejects(readCloudflareZone(manifest,credentials,id,never),{code:'invalid_response'})
    await assert.rejects(readCloudflareAccountSubscription(manifest,credentials,id,never),{code:'invalid_response'})
  }
  await assert.rejects(readCloudflareZones(manifest,{...credentials,accountId:'not-an-account'},1,never),
    {code:'invalid_credentials'})
  await assert.rejects(readCloudflareZones({...manifest,allowedOrigins:['https://untrusted.example']},credentials,1,never),
    {code:'invalid_manifest'})
})

test('zone billing transport rejects redirects, partial and ambiguous responses without disclosing upstream content',async () => {
  const json = JSON.stringify({success:true,result:subscription})
  for (const response of [
    new Response(json,{status:206,headers:{'content-type':'application/json'}}),
    new Response(json,{headers:{'content-type':'application/json','content-range':'items 0-3/4'}}),
    new Response(json,{headers:{'content-type':'application/json','x-next-page':'2'}}),
    new Response('{"success":true,"result":{"price":20,"price":0}}',{headers:{'content-type':'application/json'}}),
    success(subscription,{page:1})
  ]) {
    await assert.rejects(zoneSubscription(response),{code:'invalid_response'})
  }
  await assert.rejects(zoneSubscription(Response.redirect('https://untrusted.example/',302)),
    {code:'upstream_error',httpStatus:302})
  await assert.rejects(readCloudflareZoneSubscription(manifest,credentials,zoneId,async () => {
    throw new Error('fixture-token in upstream error')
  }),{code:'upstream_error',message:'upstream_error'})
})

test('zone billing transports standard Retry-After values for 429 and 503',async () => {
  const before = Date.now()
  await assert.rejects(zoneSubscription(new Response(null,{status:429,headers:{'retry-after':'15'}})),error => {
    assert.ok(error instanceof Error)
    const provider = error as Error & {code:string; retryAt:number; httpStatus:number}
    assert.equal(provider.code,'rate_limited')
    assert.equal(provider.httpStatus,429)
    assert.ok(provider.retryAt >= before + 15_000 && provider.retryAt <= Date.now() + 15_000)
    return true
  })
  await assert.rejects(accountSubscription(new Response(null,{status:503,headers:{'retry-after':'Fri, 04 Dec 2026 12:00:00 GMT'}})),
    {code:'upstream_error',httpStatus:503,retryAt:1796385600000})
})
