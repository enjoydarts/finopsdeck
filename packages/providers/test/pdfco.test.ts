import assert from 'node:assert/strict'
import {test} from 'node:test'
import {findProvider} from '../src/index.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'
import {collectPdfcoPage} from '../pdfco/adapter.ts'

const manifest=findProvider('pdfco')!
const credentials={apiKey:'synthetic-pdfco-key'}
const started='2026-12-01T10:15:00.000Z',received='2026-12-01T10:15:02.000Z'
function fixture(response:Response){
  let calls=0
  const fetcher:typeof fetch=async(input,init)=>{
    assert.equal(++calls,1)
    assert.equal(String(input),'https://api.pdf.co/v1/account/credit/balance')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    const headers=new Headers(init?.headers)
    assert.equal(headers.get('x-api-key'),credentials.apiKey)
    assert.equal(headers.get('authorization'),null)
    assert.equal(init?.body,undefined)
    return response
  }
  return collectPdfcoPage(manifest,credentials,started,fetcher,()=>received)
}

test('PDF.co records each complete account balance at receipt, including zero and lossless integers',async()=>{
  for(const value of ['0','99795868','9007199254740993']){
    const page=await fixture(new Response('{"remainingCredits":'+value+'}',{headers:{'Content-Type':'application/json'}}))
    assert.deepEqual(page.observations,[{metricId:'pdfco.remaining_credits',kind:'balance',unit:'credits',value,resourceId:'account',observedAt:received,
      source:'api',quality:'actual',coverage:'account',completeness:'complete'}])
    assert.deepEqual(page.sources,[{id:'account-balance',status:'available'}])
    assert.deepEqual(page.refreshMetricIds,['pdfco.remaining_credits'])
    assert.deepEqual(await mapCostRecords('pdfco','fixture',page.observations),[])
  }
})

test('PDF.co rejects missing, fractional, negative, conflicting and document-operation responses',async()=>{
  for(const body of [null,[],{}, {remainingCredits:null},{remainingCredits:'7'},{remainingCredits:true},{remainingCredits:2.5},
    {remainingCredits:-1},{remainingCredits:0,error:true},{remainingCredits:0,status:402},{remainingCredits:7,url:'https://example.invalid/private.pdf',credits:5}]){
    await assert.rejects(fixture(Response.json(body)),{code:'invalid_response',sources:[{id:'account-balance',status:'unavailable',error:'invalid_response'}]})
  }
})

test('PDF.co rejects duplicate and partial balances and preserves retry or denial status',async()=>{
  for(const response of [new Response('{"remainingCredits":10,"remainingCredits":0}',{headers:{'content-type':'application/json'}}),
    Response.json({remainingCredits:0},{status:206}),Response.json({remainingCredits:0},{headers:{'content-range':'bytes 0-9/120'}}),
    new Response(null,{status:204})])await assert.rejects(fixture(response),{code:'invalid_response'})
  for(const [status,code] of [[401,'unauthorized'],[403,'unauthorized'],[429,'rate_limited'],[503,'upstream_error']] as const){
    await assert.rejects(fixture(Response.json({remainingCredits:0},{status,headers:{'retry-after':'30'}})),(error:any)=>{
      assert.equal(error.code,code)
      assert.deepEqual(error.sources,[{id:'account-balance',status:'unavailable',error:code}])
      if(status===429)assert.ok(error.retryAt)
      return true
    })
  }
  await assert.rejects(fixture(Response.json({remainingCredits:0},{status:402})))
})
