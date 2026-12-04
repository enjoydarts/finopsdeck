import assert from 'node:assert/strict'
import test from 'node:test'
import {createProviderHttp, ProviderError, type Endpoint} from '../../plugin-sdk/src/index.ts'
import {findProvider} from '../src/index.ts'

const manifest = findProvider('mistral')!
const standard = {apiKey:'fixture-key',mistralScope:'standard'}
const files = {auth:'bearer',path:'/v1/files',pageParameter:'page'} as const
const batch = {...files,path:'/v1/batch/jobs'} as const
const admin = {auth:'x-api-key',path:'/v1/admin/spend-limit'} as const

test('Mistral standard sends only the documented list requests and bounded page numbers', async () => {
  for (const endpoint of [files,batch]) {
    const requests:URL[] = []
    const reader = createProviderHttp(manifest,endpoint,standard,async (input,init) => {
      requests.push(new URL(String(input)))
      assert.equal(init?.method,'GET')
      assert.equal(init?.body,undefined)
      assert.equal(init?.redirect,'manual')
      assert.equal(init?.credentials,'omit')
      assert.deepEqual(Object.fromEntries(new Headers(init?.headers)),{accept:'application/json',authorization:'Bearer fixture-key'})
      return Response.json({data:[]})
    })
    for (const cursor of [-1,1,0.5,'0','https://untrusted.invalid',4]) {
      await assert.rejects(reader.get(cursor),{code:'unsupported_cursor'})
    }
    await reader.get()
    await assert.rejects(reader.get(0),{code:'unsupported_cursor'})
    for (const page of [1,2,3]) await reader.get(page)
    await assert.rejects(reader.get(4),{code:'unsupported_cursor'})
    assert.equal(requests.length,4)
    for (const [page,url] of requests.entries()) {
      assert.equal(url.origin,'https://api.mistral.ai')
      assert.equal(url.pathname,endpoint.path)
      const filters = endpoint === files ? {include_total:'true'} : {created_by_me:'false',order_by:'-created'}
      assert.deepEqual(Object.fromEntries(url.searchParams),{page:String(page),page_size:'100',...filters})
    }
  }
})

test('Mistral transport rejects crossed scopes, alternate routes, hosts and endpoint overrides before fetch', () => {
  let calls = 0
  const fetcher = async () => { calls++; return Response.json({}) }
  assert.throws(() => createProviderHttp(manifest,files,{apiKey:'fixture-key'},fetcher),{code:'invalid_manifest'})
  for (const endpoint of [admin,files]) {
    assert.throws(() => createProviderHttp(manifest,endpoint,{...standard,mistralScope:'unknown'},fetcher),{code:'invalid_credentials'})
  }
  for (const endpoint of [admin,{...files,auth:'x-api-key'},{...files,path:'/v1/admin/usage'},
    {...files,path:'/v1/files/test/content'},{...files,path:'/v1/batch/jobs?status=RUNNING'},{...files,pageParameter:'cursor'},
    {...files,origin:'https://untrusted.invalid'},{...files,method:'POST'},{...files,json:()=>({})}]) {
    assert.throws(() => createProviderHttp(manifest,endpoint as Endpoint,standard,fetcher),{code:'invalid_manifest'})
  }
  assert.throws(() => createProviderHttp({...manifest,allowedOrigins:['https://untrusted.invalid']},files,standard,fetcher),{code:'invalid_manifest'})
  assert.equal(calls,0)
})

test('Mistral standard rejects partial or ambiguous payloads, preserves safe errors and never retries', async () => {
  const cases = [
    [Response.json({data:[]},{status:206}),'invalid_response'],
    [Response.json({data:[]},{headers:{'content-range':'items 0-0/2'}}),'invalid_response'],
    [Response.json({data:[]},{headers:{'x-next-cursor':'private'}}),'invalid_response'],
    [new Response('{"total":1,"total":0}',{headers:{'content-type':'application/json'}}),'invalid_response'],
    [new Response(null,{status:302,headers:{location:'https://untrusted.invalid'}}),'upstream_error'],
    [new Response('private',{status:402}),'upstream_error'],
    [new Response('private',{status:403}),'unauthorized'],
    [new Response('private',{status:429,headers:{'retry-after':'60'}}),'rate_limited']
  ] as const
  for (const [response,code] of cases) {
    let calls = 0
    const reader = createProviderHttp(manifest,files,standard,async () => { calls++; return response })
    await assert.rejects(reader.get(0),error => {
      assert.ok(error instanceof ProviderError)
      assert.equal(error.message,code)
      if (response.status >= 300) assert.equal(error.httpStatus,response.status)
      if (response.status === 429) assert.ok(error.retryAt && error.retryAt > Date.now())
      return true
    })
    assert.equal(calls,1)
  }
})
