import assert from 'node:assert/strict'
import test from 'node:test'
import {createProviderHttp,type Endpoint,type Manifest} from '../src/index.ts'

const manifest=(id:string,origins:string[],keys:string[]):Manifest=>({
  id,name:id,version:'1.0.0',sdkVersion:'1',category:'communication',docsUrl:'https://example.invalid',
  verification:'fixture_tested',synthetic:false,capabilities:['usage'],allowedOrigins:origins,
  fields:keys.map(key=>({id:key,labelKey:key,kind:key==='apiKey'?'secret':'text',required:key!=='region'&&key!=='accountId'})),
  connections:[],jobs:[],metrics:[]
})
const sendGrid=manifest('sendgrid',['https://api.sendgrid.com','https://api.eu.sendgrid.com'],['apiKey','region'])
const mailtrap=manifest('mailtrap',['https://mailtrap.io'],['apiKey','accountId'])
const bulkSms=manifest('bulksms',['https://api.bulksms.com'],['apiKey','keyId'])
const token={apiKey:'fixture'}

test('communication reports bind regional reads, typed query parameters, and one authentication header',async()=>{
  const requests: [URL,Headers][]=[]
  const fetcher:typeof fetch=async(input,init)=>{
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.credentials,'omit')
    assert.equal(init?.body,undefined)
    requests.push([new URL(String(input)),new Headers(init?.headers)])
    return Response.json([])
  }
  const day='2026-11-28'
  const reads=[
    createProviderHttp(sendGrid,{auth:'sendgrid-report-read',path:'/v3/subusers/stats',sendGridDate:day,sendGridSubusers:['one@example.invalid','two']},{...token,region:'eu'},fetcher),
    createProviderHttp(mailtrap,{auth:'mailtrap-report-read',path:'/api/stats/date',mailtrapDate:day},token,fetcher),
    createProviderHttp(bulkSms,{auth:'bulksms-report-read',path:'/v1/messages',bulkSmsDate:day,bulkSmsBeforeId:'9223372036854775807'},{...token,keyId:'example-token'},fetcher)
  ]
  for (const read of reads) {
    await assert.rejects(read.get('arbitrary'),{code:'unsupported_cursor'})
    await read.get()
    await assert.rejects(read.get(),{code:'unsupported_cursor'})
  }
  assert.equal(requests[0]![0].origin,'https://api.eu.sendgrid.com')
  assert.deepEqual([...requests[0]![0].searchParams],[['aggregated_by','day'],['start_date',day],['end_date',day],
    ['limit','10'],['offset','0'],['subusers','one@example.invalid'],['subusers','two']])
  assert.equal(requests[0]![1].get('authorization'),'Bearer fixture')
  assert.equal(requests[1]![0].href,'https://mailtrap.io/api/stats/date?start_date='+day+'&end_date='+day)
  assert.equal(requests[1]![1].get('authorization'),'Bearer fixture')
  assert.equal(requests[1]![1].get('api-token'),null)
  assert.deepEqual(Object.fromEntries(requests[2]![0].searchParams),{
    filter:'submission.date>=2026-11-28T00:00:00Z&submission.date<2026-11-29T00:00:00Z&id<9223372036854775807',
    sortOrder:'DESCENDING',limit:'100'
  })
  assert.equal(requests[2]![1].get('authorization'),'Basic '+btoa('example-token:fixture'))
})

test('credentials cannot reach write operations, unapproved URLs, or malformed report scopes',()=>{
  const never:typeof fetch=async()=>assert.fail('reached an unreviewed destination')
  const routes: [Manifest,Endpoint,Record<string,string>][]=[
    [sendGrid,{auth:'bearer',path:'/v3/user/credits'},token],
    [sendGrid,{auth:'sendgrid-report-read',path:'/v3/user/credits',origin:'https://api.eu.sendgrid.com'},token],
    [sendGrid,{auth:'sendgrid-report-read',path:'/v3/mail/send',emptyPost:true},token],
    [sendGrid,{auth:'sendgrid-report-read',path:'/v3/stats',sendGridDate:'2026-02-30'},token],
    [sendGrid,{auth:'sendgrid-report-read',path:'/v3/subusers/credits',sendGridSubuser:'../user'},token],
    [sendGrid,{auth:'sendgrid-report-read',path:'/v3/subusers',sendGridOffset:300},token],
    [mailtrap,{auth:'mailtrap-report-read',path:'/api/stats/date',mailtrapDate:'2026-11-28',bulkSmsDate:'2026-11-28'},token],
    [mailtrap,{auth:'mailtrap-report-read',path:'/api/accounts/123/stats'},token],
    [mailtrap,{auth:'mailtrap-report-read',path:'/api/accounts?limit=100'},token],
    [bulkSms,{auth:'bulksms-report-read',path:'/v1/messages/send'},{...token,keyId:'abc'}],
    [bulkSms,{auth:'bulksms-report-read',path:'/v1/messages',bulkSmsDate:'2026-11-28',bulkSmsBeforeId:'1&direction==SENT'},{...token,keyId:'abc'}]
  ]
  for(const [provider,endpoint,credentials] of routes) {
    assert.throws(()=>createProviderHttp(provider,endpoint,credentials,never),{code:'invalid_manifest'})
  }
  assert.throws(()=>createProviderHttp(sendGrid,{auth:'sendgrid-report-read',path:'/v3/user/credits'},
    {...token,region:'other'},never),{code:'invalid_credentials'})
})

test('communication reports reject partial responses, duplicate keys, and redirects',async()=>{
  for(const response of [Response.json([],{status:206}),
    Response.json([],{headers:{'x-next-page':'2'}}),
    Response.json([],{headers:{link:'</v1/messages>; rel="prev next"'}}),
    new Response('{"credits":1,"credits":0}',{headers:{'content-type':'application/json'}}),
    new Response(null,{status:302,headers:{location:'https://example.invalid/'}})]) {
    const http=createProviderHttp(mailtrap,{auth:'mailtrap-report-read',path:'/api/accounts'},token,async()=>response)
    await assert.rejects(http.get(),{code:response.status===302?'upstream_error':'invalid_response'})
  }
})
