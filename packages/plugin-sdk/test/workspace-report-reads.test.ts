import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createProviderHttp,type Endpoint,type Manifest} from '../src/index.ts'

function manifest(id:string,host:string):Manifest{
  const origin='https://'+host
  return {id,name:id,version:'1.0.0',sdkVersion:'1',category:'developer_tools',docsUrl:origin,
    verification:'fixture_tested',synthetic:false,capabilities:['usage'],allowedOrigins:[origin],connections:[],
    jobs:[{id:'snapshot',intervalSeconds:3600,minIntervalSeconds:300,maxRequests:16,capabilities:['usage']}],metrics:[],
    fields:[{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true}]}
}
const banner=manifest('bannerbear','api.bannerbear.com')
const pdf=manifest('pdfshift','api.pdfshift.io')
const bitly=manifest('bitly','api-ssl.bitly.com')
const secret={apiKey:'fixture-token'}
const date='2026-12-31'
const organization='O1234'
const group='B1234'

test('workspace providers restrict account reads to native endpoints with exact dates and pagination',async()=>{
  const requests:[string,string|null,string|null][]=[]
  const fetcher:typeof fetch=async(input,init)=>{
    assert.equal(init?.method,'GET')
    assert.equal(init?.body,undefined)
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.credentials,'omit')
    const headers=new Headers(init?.headers)
    requests.push([String(input),headers.get('authorization'),headers.get('x-api-key')])
    return Response.json({})
  }
  const reads:[Manifest,Endpoint][]=[
    [banner,{auth:'bannerbear-report-read',path:'/v5/assets',bannerbearPage:3}],
    [banner,{auth:'bannerbear-report-read',path:'/v2/projects',bannerbearPage:4}],
    [pdf,{auth:'pdfshift-report-read',path:'/v3/logs',pdfshiftDate:date,pdfshiftCursor:'9223372036854775807'}],
    [pdf,{auth:'pdfshift-report-read',path:'/v3/invoices'}],
    [bitly,{auth:'bitly-report-read',path:'/v4/groups',bitlyOrganization:organization}],
    [bitly,{auth:'bitly-report-read',path:'/v4/groups/{group_guid}/historical_usage',bitlyGroup:group,bitlyDate:date}],
    [bitly,{auth:'bitly-report-read',path:'/v4/organizations/{organization_guid}/shorten_counts',bitlyOrganization:organization,bitlyDate:date}]
  ]
  for(const [provider,endpoint] of reads){
    const reader=createProviderHttp(provider,endpoint,secret,fetcher)
    await assert.rejects(reader.get('wrong'),{code:'unsupported_cursor'})
    await reader.get()
    await assert.rejects(reader.get(),{code:'unsupported_cursor'})
  }
  assert.deepEqual(requests,[
    ['https://api.bannerbear.com/v5/assets?page=3','Bearer fixture-token',null],
    ['https://api.bannerbear.com/v2/projects?page=4','Bearer fixture-token',null],
    ['https://api.pdfshift.io/v3/logs?limit=100&before=2027-01-01T00%3A00%3A00.000Z&cursor=9223372036854775807',null,'fixture-token'],
    ['https://api.pdfshift.io/v3/invoices',null,'fixture-token'],
    ['https://api-ssl.bitly.com/v4/groups?organization_guid=O1234','Bearer fixture-token',null],
    ['https://api-ssl.bitly.com/v4/groups/B1234/historical_usage?start_date=2026-12-31&end_date=2027-01-01&unit=day','Bearer fixture-token',null],
    ['https://api-ssl.bitly.com/v4/organizations/O1234/shorten_counts?unit=day&units=1&unit_reference=2026-12-31T23%3A59%3A59Z','Bearer fixture-token',null]
  ])
})

test('workspace credentials cannot select raw fields, unverified paths, foreign identifiers or write actions',()=>{
  const reads:[Manifest,Endpoint][]=[
    [banner,{auth:'bearer',path:'/v5/account'}],
    [banner,{auth:'bannerbear-report-read',path:'/v5/assets',bannerbearPage:4}],
    [banner,{auth:'bannerbear-report-read',path:'/v5/images'}],
    [pdf,{auth:'pdfshift-report-read',path:'/v3/convert/pdf'}],
    [pdf,{auth:'pdfshift-report-read',path:'/v3/logs',pdfshiftDate:date,pdfshiftCursor:'9223372036854775808'}],
    [pdf,{auth:'pdfshift-report-read',path:'/v3/logs',pdfshiftDate:'2025-02-29'}],
    [pdf,{auth:'pdfshift-report-read',path:'/v3/invoices?limit=100'}],
    [bitly,{auth:'bitly-report-read',path:'/v4/groups/{group_guid}/feature_usage',bitlyGroup:'../outside'}],
    [bitly,{auth:'bitly-report-read',path:'/v4/user',json:()=>({})}],
    [bitly,{auth:'bitly-report-read',path:'/v4/groups',bitlyOrganization:organization,bannerbearPage:1}],
    [bitly,{auth:'bitly-report-read',path:'/v4/organizations?include_all=true'}]
  ]
  for(const [provider,endpoint] of reads)assert.throws(
    ()=>createProviderHttp(provider,endpoint,secret,async()=>assert.fail('unguarded request')),{code:'invalid_manifest'})
})
