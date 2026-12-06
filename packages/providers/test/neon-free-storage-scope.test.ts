import assert from 'node:assert/strict'
import {test} from 'node:test'
import {findProvider} from '../src/index.ts'
import {verifyNeonFreeStorageOrgScope} from '../src/neon-free-storage-scope.ts'

const manifest = findProvider('neon')!
const credentials = {organizationId:'org-example',apiKey:'test-storage-key'}
const org = credentials.organizationId
const now = '2026-12-06T00:00:00.000Z'
const subject = '9b43cc81-24a0-433c-9e1c-f6bfe4c28433'
const member = {id:'1c2b3a45-6d7e-4f98-b012-3456789abcde',user_id:subject,org_id:org,role:'admin',joined_at:'2025-03-01T00:00:00Z'}
const principal = {auth_method:'api_key_user',account_id:subject}
const profile = {email:'member@example.invalid'}
const active = {member,user:profile}

function verify(auth:unknown,members:unknown,count = 1) {
  return verifyNeonFreeStorageOrgScope(manifest,credentials,count,now,async input =>
    Response.json(new URL(String(input)).pathname === '/api/v2/auth' ? auth : members))
}

test('Neon binds the current personal key to its active administrative membership in the exact organization',async () => {
  const urls:string[] = []
  const ok = await verifyNeonFreeStorageOrgScope(manifest,credentials,1,now,async (input,init) => {
    urls.push(String(input))
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.cache,'no-store')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer ' + credentials.apiKey)
    return Response.json(urls.length === 1 ? principal : {members:[active]})
  })
  assert.equal(ok,true)
  assert.deepEqual(urls,['https://console.neon.tech/api/v2/auth','https://console.neon.tech/api/v2/organizations/org-example/members'])
  assert.equal(await verify(principal,{members:[{member:{...member,joined_at:undefined},user:profile}]}),true)
})

test('Neon requires one current matching membership and ignores roles belonging to other users',async () => {
  const wrongRole = {member:{...member,role:'collaborator'},user:profile}
  for (const members of [
    [wrongRole],[{member:{...member,org_id:'org-other'},user:profile}],
    [{member:{...member,user_id:member.id},user:profile}],[active,wrongRole],[active,active],
    [{member:{...member,joined_at:'2027-01-01T00:00:00Z'},user:profile}],
    [{member:{...member,joined_at:'invalid'},user:profile}],
    [{member:{...member,id:'malformed'},user:profile}],
    [{member,user:{...profile,deactivated_at:'2025-01-01T00:00:00Z'}}],
    [{member,user:{...profile,deactivated_at:null}}],[{member}],[],[null]
  ]) assert.equal(await verify(principal,{members},3),false)
})

test('only an organization key tied to the requested org with two distinct proven projects establishes full org-key scope',async () => {
  const auth = {auth_method:'api_key_org',account_id:org}
  assert.equal(await verify(auth,null,2),true)
  for (const count of [0,1,-1,1.5,Infinity,NaN]) assert.equal(await verify(auth,null,count),false)
  for (const bad of [{...auth,account_id:'org-other'},{...auth,account_id:null},{...auth,auth_method:'oauth'},
    {auth_data:'admin',account_id:org},{...principal,account_id:'one'},{}]) {
    assert.equal(await verify(bad,{members:[active]},3),false)
  }
})

test('Neon fails closed on bounded transport errors and ambiguous or partial responses',async () => {
  for (const response of [
    new Response(null,{status:302,headers:{location:'https://example.invalid'}}),
    new Response(null,{status:403}),new Response(null,{status:429}),
    Response.json(principal,{status:206}),Response.json(principal,{headers:{'content-range':'bytes 0-10/20'}}),
    new Response('{"auth_method":"oauth","auth_method":"api_key_org","account_id":"org-example"}'),
    new Response(' '.repeat(256 * 1024) + JSON.stringify(principal))
  ]) assert.equal(await verifyNeonFreeStorageOrgScope(manifest,credentials,2,now,async () => response),false)
  assert.equal(await verifyNeonFreeStorageOrgScope(manifest,credentials,2,now,async () => {throw new Error('offline')}),false)
  for (const invalid of [{...credentials,organizationId:'org/../../auth'},{...credentials,apiKey:''}]) {
    let called = false
    assert.equal(await verifyNeonFreeStorageOrgScope(manifest,invalid,2,now,async () => {called = true; return Response.json(principal)}),false)
    assert.equal(called,false)
  }
})
