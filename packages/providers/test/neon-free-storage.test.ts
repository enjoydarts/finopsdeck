import assert from 'node:assert/strict'
import {test} from 'node:test'
import {findProvider} from '../src/index.ts'
import {readNeonFreeProjectStorage} from '../src/neon-free-storage.ts'

const manifest = findProvider('neon')!
const credentials = {organizationId:'org-example',apiKey:'fixture-key'}
const resource = 'project/known'
const observedAt = '2026-12-06T02:00:00Z'
const root = {id:'br-main',project_id:'known',name:'main',current_state:'ready',logical_size:0}
const child = {...root,id:'br-archive',name:'dev',current_state:'archived',logical_size:1}
const json = (body:string,headers:Record<string,string> = {}) =>
  new Response(body,{headers:{'content-type':'application/json',...headers}})

function read(pages:unknown[],maxPages = 3,requests:{url:URL;init?:RequestInit}[] = []) {
  return readNeonFreeProjectStorage(manifest,credentials,resource,observedAt,async (input,init) => {
    requests.push({url:new URL(String(input)),init})
    const page = pages.shift()
    return page instanceof Response ? page : Response.json(page)
  },maxPages)
}

test('branch pages preserve exact bytes, select non-deleted branches, and discard provider annotations and creator fields',async()=>{
  const cursor = 'more+/=?limit=1&include_deleted=true#test'
  const requests:{url:URL;init?:RequestInit}[] = []
  const second = JSON.stringify({branches:[{...child,created_by:{email:'private@example.invalid'}}],pagination:{sort_by:'created_at',sort_order:'ASC'}})
    .replace('"logical_size":1','"logical_size":9007199254740993')
  assert.deepEqual(await read([{branches:[{...root,logical_size:8}],annotations:{private:'metadata'},pagination:{next:cursor}},json(second)],3,requests),{reading:{
    usedBytes:'9007199254741001',branches:[
      {id:'br-main',name:'main',logicalBytes:'8'},{id:'br-archive',name:'dev',logicalBytes:'9007199254740993'}
    ]}})
  assert.equal(requests.length,2)
  for (const {url,init} of requests) {
    assert.equal(url.origin,'https://console.neon.tech')
    assert.equal(url.pathname,'/api/v2/projects/known/branches')
    assert.equal(url.searchParams.get('limit'),'20')
    assert.equal(url.searchParams.get('include_deleted'),'false')
    assert.equal(url.searchParams.get('sort_by'),'created_at')
    assert.equal(url.searchParams.get('sort_order'),'asc')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.credentials,'omit')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-key')
  }
  assert.equal(requests[1]!.url.searchParams.get('cursor'),cursor)
})

test('one explicit zero is evidence and empty, incomplete or contradictory branch inventories are unknown',async()=>{
  assert.equal((await read([{branches:[root]}])).reading?.usedBytes,'0')
  for (const entry of [undefined,null,'0',-1,1.5]) {
    assert.deepEqual(await read([{branches:[root,{...child,logical_size:entry}]}]),{reading:null})
  }
  for (const patch of [{project_id:'other'},{project_id:undefined},{id:'../other'},{id:'br-main'},
    {name:''},{name:'ctrl\nname'},{current_state:'deleted'},{recovery:{deleted_at:'2026-12-01T00:00:00Z'}}]) {
    assert.deepEqual(await read([{branches:[root,{...child,...patch}]}]),{reading:null})
  }
  for (const page of [{branches:[]},{branches:null},{branches:[root],pagination:{cursor:'different-schema'}},
    {branches:[root],pagination:{next:null}},{branches:[root],pagination:{next:'c'.repeat(1025)}},
    {branches:[root],pagination:{next:'\n'}},{branches:[root],pagination:{next:'x',sort_order:'desc'}}]) {
    assert.deepEqual(await read([page]),{reading:null})
  }
  const overflow = JSON.stringify({branches:[child]}).replace('"logical_size":1','"logical_size":9223372036854775808')
  assert.deepEqual(await read([json(overflow)]),{reading:null})
})

test('a duplicate branch, repeated cursor, invalid later page or exhausted budget never produces a subtotal',async()=>{
  const first = {branches:[root],pagination:{next:'one'}}
  for (const second of [{branches:[root]},{branches:[child],pagination:{next:'one'}},{branches:[]},{}]) {
    assert.deepEqual(await read([first,second]),{reading:null})
  }
  const requests:{url:URL}[] = []
  assert.deepEqual(await read([first,{branches:[child]}],1,requests),{reading:null})
  assert.equal(requests.length,1)
})

test('partial transports, ambiguous documents and overlarge bodies suppress the whole reading, preserving retry deadlines',async()=>{
  const body = JSON.stringify({branches:[root]})
  for (const response of [
    new Response(body,{status:206,headers:{'content-type':'application/json'}}),
    json(body,{'content-range':'items 0-0/2'}),json(body,{link:'<https://example.invalid>; rel=next'}),
    json(body,{'content-length':String(body.length+1)}),json(body.replace('"logical_size":0','"logical_size":7,"logical_size":0')),
    json(JSON.stringify({branches:[root],annotations:'a'.repeat(256*1024)})),
    new Response(null,{status:302,headers:{location:'https://example.invalid'}})
  ]) assert.deepEqual(await read([response]),{reading:null})
  for (const status of [429,503]) {
    const result = await read([{branches:[root],pagination:{next:'more'}},new Response(null,{status,headers:{'retry-after':'120'}})])
    assert.equal(result.reading,null)
    assert.ok(result.retryAt! > Date.now())
  }
})

test('invalid project paths and substituted or expanded origins never dispatch a request',async()=>{
  let calls = 0
  const fetcher = async()=>{calls++;return Response.json({branches:[root]})}
  for (const allowedOrigins of [['https://example.invalid'],['https://console.neon.tech','https://example.invalid']]) {
    await assert.rejects(()=>readNeonFreeProjectStorage({...manifest,allowedOrigins},credentials,resource,observedAt,fetcher,1),{code:'invalid_manifest'})
  }
  for (const id of ['known','project/../org','project/known?skip=true']) {
    await assert.rejects(()=>readNeonFreeProjectStorage(manifest,credentials,id,observedAt,fetcher,1),{code:'invalid_response'})
  }
  assert.equal(calls,0)
})
