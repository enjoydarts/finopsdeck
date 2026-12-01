import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'
import {findProvider} from '../src/catalog.ts'

const manifest = findProvider('wasabi')!
const credentials = {accessKeyId:'fixture-access',secretAccessKey:'fixture-secret'}
const asOf = '2026-11-30T08:00:00.000Z'
const bucket = {path:'/v1/standalone/utilizations/bucket?pageNum=0&pageSize=100',auth:'wasabi-stats',
  window:'previous_utc_day_from_to_boundary_dates',pageParameter:'pageNum'} as const

test('Wasabi transport binds the bucket page and both UTC date boundaries', async () => {
  const pages: string[] = []
  const http = createProviderHttp(manifest,bucket,credentials,async(input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://stats.wasabisys.com')
    assert.equal(url.pathname,'/v1/standalone/utilizations/bucket')
    assert.equal(url.searchParams.get('pageSize'),'100')
    assert.equal(url.searchParams.get('from'),'2026-11-29')
    assert.equal(url.searchParams.get('to'),'2026-11-30')
    assert.equal(init?.method,'GET')
    assert.equal(new Headers(init?.headers).get('authorization'),'fixture-access:fixture-secret')
    pages.push(url.searchParams.get('pageNum')!)
    return Response.json([])
  },undefined,asOf)
  for (const page of [0,1,2,3]) await http.get(page)
  await assert.rejects(http.get(4),{code:'unsupported_cursor'})
  await assert.rejects(http.get('2'),{code:'unsupported_cursor'})
  assert.deepEqual(pages,['0','1','2','3'])
})

test('Wasabi transport rejects redirects, partial HTTP reports and duplicate members', async () => {
  for (const [body,init] of [
    ['{}',{status:302,headers:{location:'https://example.com/new'}}],
    ['{}',{status:206}],
    ['{}',{headers:{'content-range':'items 0-2/9'}}],
    ['{}',{headers:{link:'</v1/standalone/utilizations/bucket?pageNum=1>; rel="next"'}}],
    ['{"Records":[],"Records":[]}',{}]
  ] as const) {
    const http = createProviderHttp(manifest,bucket,credentials,async() => new Response(body,{
      ...init,headers:{'content-type':'application/json',...('headers' in init ? init.headers : {})}
    }),undefined,asOf)
    await assert.rejects(http.get(),{code:'status' in init && init.status === 302 ? 'upstream_error' : 'invalid_response'})
  }
  assert.throws(() => createProviderHttp(manifest,{...bucket,path:bucket.path + '&latest=true'},credentials,fetch,undefined,asOf),
    {code:'invalid_manifest'})
})
