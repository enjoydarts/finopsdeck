import assert from 'node:assert/strict'
import {test} from 'node:test'
import {maxResponseBytes, ProviderError} from '../../plugin-sdk/src/index.ts'
import {cloudflareRegistrarDomain, isCloudflareRegistrarCursor, readCloudflareRegistrar} from '../cloudflare/registrar.ts'
import {findProvider} from '../src/catalog.ts'

const manifest = findProvider('cloudflare')!
const credentials = {accountId:'a'.repeat(32), apiKey:'fixture-registrar-token'}
const registration = {
  domain_name:'Bücher.example.', created_at:'2024-02-29T13:30:00+01:00', expires_at:'2027-03-01T12:30:00Z',
  status:'active', auto_renew:true, locked:false, privacy_mode:'redaction',
  registrant:{email:'private@example.invalid'}, hosted_url:'https://private.invalid/registrations',
  authorization_code:credentials.apiKey
}

function page(rows: unknown[] = [registration], cursor: unknown = '') {
  return {success:true, errors:[], messages:[], result:rows, result_info:{count:rows.length, per_page:50, cursor}}
}

function read(body: unknown, cursor?: string) {
  return readCloudflareRegistrar(manifest, credentials, cursor, async () => Response.json(body))
}

test('queries the account Registrar using an opaque cursor and bearer authentication', async () => {
  const cursors: (string | null)[] = []
  const next = ' next +/&sort_by=registry_expires_at#page=%00? '
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://api.cloudflare.com')
    assert.equal(url.pathname, '/client/v4/accounts/' + credentials.accountId + '/registrar/registrations')
    assert.equal(url.hash, '')
    assert.equal(url.searchParams.get('per_page'), '50')
    assert.equal(url.searchParams.get('sort_by'), 'name')
    const cursor = url.searchParams.get('cursor')
    cursors.push(cursor)
    assert.deepEqual([...url.searchParams.keys()], cursor === null ? ['per_page','sort_by'] : ['per_page','sort_by','cursor'])
    assert.equal(init?.method, 'GET')
    assert.equal(init?.body, undefined)
    assert.equal(init?.redirect, 'manual')
    assert.equal(init?.credentials, 'omit')
    assert.equal(init?.cache, 'no-store')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + credentials.apiKey)
    return Response.json(cursor === null ? page([registration], next) : page([], ''))
  }

  const first = await readCloudflareRegistrar(manifest, {...credentials, databaseId:'legacy'}, undefined, fetcher)
  assert.deepEqual(first, {rows:[{
    domainName:'xn--bcher-kva.example', createdAt:'2024-02-29T12:30:00.000Z', expiresAt:'2027-03-01T12:30:00.000Z',
    status:'active', autoRenew:true, locked:false, privacyMode:'redaction'
  }], nextCursor:next})
  assert.deepEqual(await readCloudflareRegistrar(manifest, credentials, first.nextCursor!, fetcher), {rows:[], nextCursor:null})
  assert.deepEqual(cursors, [null, next])
})

test('canonicalizes domain identity and rejects URL syntax, addresses and malformed labels', () => {
  assert.equal(cloudflareRegistrarDomain('BÜCHER.EXAMPLE.'), 'xn--bcher-kva.example')
  assert.equal(cloudflareRegistrarDomain('例え。テスト'), 'xn--r8jz45g.xn--zckzah')
  for (const value of [null,'localhost','example..com','example.com..','https://example.com','example.com/path',
    'example.com:443','user@example.com','127.0.0.1','[::1]','xn--.com','-a.com','a_.com','example.com\n',
    'example%2ecom','example.com#anchor','example.com?key','exa\u0000mple.com','a'.repeat(64) + '.example']) {
    assert.throws(() => cloudflareRegistrarDomain(value), {code:'invalid_response'})
  }
})

test('rejects invalid or duplicate rows without exposing vendor data', async () => {
  const invalidRows = [
    [registration, {...registration, domain_name:'XN--BCHER-KVA.EXAMPLE'}],
    [{...registration, domain_name:'user@private.example'}],
    [{...registration, created_at:'2025-02-29T00:00:00Z'}],
    [{...registration, expires_at:'2027-03-01'}],
    [{...registration, expires_at:'2027-03-01T24:00:00Z'}],
    [{...registration, expires_at:'2027-03-01T12:30:00Z\n'}],
    [{...registration, expires_at:undefined}],
    [{...registration, expires_at:null}],
    [{...registration, status:'ACTIVE'}],
    [{...registration, status:'pending'}],
    [{...registration, auto_renew:'true'}],
    [{...registration, locked:1}],
    [{...registration, privacy_mode:'proxy'}]
  ]
  for (const rows of invalidRows) {
    await assert.rejects(read(page(rows)), error => error instanceof ProviderError &&
      error.code === 'invalid_response' && !String(error).includes('private') && !String(error).includes(credentials.apiKey))
  }
  for (const status of ['registration_pending','transfer_pending']) {
    assert.equal((await read(page([{...registration, expires_at:null, status}]))).rows[0]?.expiresAt, null)
  }
})

test('checks response counts, cursor bounds and cursor progress', async () => {
  const crowded = Array.from({length:51}, (_, index) => ({...registration, domain_name:'x' + index + '.example'}))
  for (const body of [
    page(crowded), page([], 'empty-page-cursor'), page([registration], null), page([registration], 'x'.repeat(257)),
    page([registration], '中文'), page([registration], 'next\n'),
    {...page(), result_info:{count:2, per_page:50, cursor:''}},
    {...page(), result_info:{count:1, per_page:49, cursor:''}},
    {...page(), result_info:{count:'1', per_page:50, cursor:''}},
    {...page(), result_info:{count:1, per_page:50}},
    {...page(), success:false, errors:[{message:credentials.apiKey}]},
    {...page(), errors:[{message:credentials.apiKey}]}
  ]) {
    await assert.rejects(read(body), {code:'invalid_response'})
  }

  assert.equal((await read(page([registration], 'x'.repeat(256)))).nextCursor?.length, 256)
  assert.equal(isCloudflareRegistrarCursor(' x '), true)
  assert.equal(isCloudflareRegistrarCursor(null), false)
  await assert.rejects(read(page([registration], 'same'), 'same'), {code:'invalid_response'})
  for (const cursor of ['', 'a\x00', 'a\n', 'x'.repeat(257)]) {
    assert.equal(isCloudflareRegistrarCursor(cursor), false)
    let calls = 0
    await assert.rejects(readCloudflareRegistrar(manifest, credentials, cursor, async () => {
      calls++
      return Response.json(page())
    }), {code:'unsupported_cursor'})
    assert.equal(calls, 0)
  }
})

test('rejects invalid credentials and an unapproved origin before requesting', async () => {
  let calls = 0
  const fetcher: typeof fetch = async () => {
    calls++
    return Response.json(page())
  }
  await assert.rejects(readCloudflareRegistrar(manifest, {...credentials, accountId:'../private'}, undefined, fetcher), {code:'invalid_credentials'})
  await assert.rejects(readCloudflareRegistrar({...manifest, allowedOrigins:['https://private.invalid']}, credentials, undefined, fetcher), {code:'invalid_manifest'})
  assert.equal(calls, 0)
})

test('rejects partial responses, redirects, duplicate fields and oversized bodies', async () => {
  const json = JSON.stringify(page())
  const cases: [Response, string][] = [
    [Response.json(page(), {status:206}), 'invalid_response'],
    [Response.json(page(), {headers:{'content-range':'0-0/50'}}), 'invalid_response'],
    [Response.json(page(), {headers:{'x-next-cursor':'undocumented'}}), 'invalid_response'],
    [Response.redirect('https://private.invalid'), 'upstream_error'],
    [new Response(json.replace('"count":1', '"count":2,"co\\u0075nt":1'), {headers:{'content-type':'application/json'}}), 'invalid_response'],
    [new Response(json, {headers:{'content-type':'application/json', 'content-length':String(maxResponseBytes+1)}}), 'response_too_large'],
    [Response.json({...page(), extra:'x'.repeat(maxResponseBytes)}), 'response_too_large']
  ]
  for (const [response, code] of cases) {
    let calls = 0
    await assert.rejects(readCloudflareRegistrar(manifest, credentials, undefined, async () => {
      calls++
      return response
    }), {code})
    assert.equal(calls, 1)
  }
})

test('retains HTTP retry evidence while exposing only stable error codes', async () => {
  for (const [status, code] of [[429,'rate_limited'],[503,'upstream_error']] as const) {
    await assert.rejects(
      readCloudflareRegistrar(manifest, credentials, undefined, async () => Response.json(
        {message:credentials.apiKey}, {status, headers:{'retry-after':'Sat, 05 Dec 2026 12:00:00 GMT'}}
      )), error => error instanceof ProviderError && error.code === code && error.httpStatus === status &&
        error.retryAt === Date.parse('2026-12-05T12:00:00Z') && String(error) === 'ProviderError: ' + code
    )
  }
})
