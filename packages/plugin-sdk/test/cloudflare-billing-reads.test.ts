import assert from 'node:assert/strict'
import test from 'node:test'
import {createProviderHttp} from '../src/index.ts'
import {findProvider} from '../../providers/src/catalog.ts'

const manifest=findProvider('cloudflare')!
const credentials={accountId:'0192837465abcdef0192837465abcdef',apiKey:'fixture-cloudflare-token'}
const routes=['/billing/unpaid-invoice','/subscriptions','/billing/history']
const json={'Content-Type':'application/json'}

test('Cloudflare account billing readers reject conflicting JSON members and incomplete HTTP responses',async()=>{
  for(const route of routes){
    const endpoint={auth:'bearer',path:'/client/v4/accounts/{accountId}'+route} as const
    const duplicate='{"success":true,"errors":[],"result":{"amount":100,"\\u0061mount":0}}'
    await assert.rejects(createProviderHttp(manifest,endpoint,credentials,async()=>new Response(duplicate,{headers:json})).get(),
      {code:'invalid_response'})
    await assert.rejects(createProviderHttp(manifest,endpoint,credentials,async()=>Response.json({result:[]},{status:206})).get(),
      {code:'invalid_response'})
    await assert.rejects(createProviderHttp(manifest,endpoint,credentials,async()=>Response.json({result:[]},
      {headers:{'content-range':'items 0-49/100'}})).get(),{code:'invalid_response'})
    const body={success:true,errors:[],result:[]}
    assert.deepEqual(await createProviderHttp(manifest,endpoint,credentials,async()=>Response.json(body)).get(),body)
  }
})

test('Cloudflare account billing readers preserve an upstream retry deadline on 429 and 503',async()=>{
  const endpoint={auth:'bearer',path:'/client/v4/accounts/{accountId}/billing/history'} as const
  const retry=new Date(Date.now()+120_000).toUTCString()
  for(const [status,code] of [[429,'rate_limited'],[503,'upstream_error']] as const){
    const http=createProviderHttp(manifest,endpoint,credentials,async()=>new Response(null,
      {status,headers:{'Retry-After':retry}}))
    await assert.rejects(http.get(),{code,retryAt:Date.parse(retry)})
  }
})
