import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { awsSignature, awsAccountPlanRequest } from '../../plugin-sdk/src/aws-freetier.ts';
import { collectProvider } from '../src/index.ts';

const timestamp = '20150830T123600Z';
const secret = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
const date = new Date('2015-08-30T12:36:00Z');
const url = new URL('https://freetier.us-east-1.api.aws/');
const credentials = { accessKeyId: 'AKIA0000000000000000', secretAccessKey: secret };
const observed = '2026-11-30T00:00:00.000Z';
const fixture = await readFile(new URL('./fixtures/aws.json', import.meta.url), 'utf8');

test('WebCrypto signing matches the official AWS post-vanilla conformance vector', async () => {
  const emptyBodyHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  const canonical = [
    'POST',
    '/',
    '',
    'host:example.amazonaws.com\nx-amz-date:' + timestamp + '\n',
    'host;x-amz-date',
    emptyBodyHash
  ].join('\n');
  assert.equal(
    await awsSignature(secret, 'service', timestamp, canonical),
    '5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b'
  );
});

test('the fixed AWS read signs its actual JSON body, host, target and temporary token', async () => {
  const request = await awsAccountPlanRequest(url, credentials, date);
  assert.equal(request.method, 'POST');
  assert.equal(request.body, '{}');
  const header = new Headers(request.headers);
  assert.equal(header.get('x-amz-target'), 'AWSFreeTierService.GetAccountPlanState');
  assert.equal(header.get('content-type'), 'application/x-amz-json-1.0');
  assert.equal(header.get('x-amz-date'), timestamp);
  assert.equal(
    header.get('authorization'),
    'AWS4-HMAC-SHA256 Credential=' +
      credentials.accessKeyId +
      '/20150830/us-east-1/freetier/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-target, Signature=99745f0df815064954b662651fa8d36302929b6705f653ac5cb04adcb23e3cdf'
  );
  const temp = { ...credentials, accessKeyId: 'ASIA0000000000000000', sessionToken: 'fixture+/=' };
  const temporary = await awsAccountPlanRequest(url, temp, date);
  assert.equal(new Headers(temporary.headers).get('x-amz-security-token'), 'fixture+/=');
  assert.match(
    new Headers(temporary.headers).get('authorization')!,
    /;x-amz-security-token;x-amz-target, Signature=80352b3a6c9243450bb6a808506d83477be8706420a7a18be139486e96204ef6$/
  );
  for (const wrong of [
    'https://freetier.us-east-1.api.aws/v2',
    'https://costexplorer.us-east-1.amazonaws.com/',
    'https://freetier.us-east-1.api.aws/?Action=other'
  ]) {
    await assert.rejects(awsAccountPlanRequest(new URL(wrong), credentials, date), { code: 'invalid_manifest' });
  }
  await assert.rejects(awsAccountPlanRequest(url, { ...temp, sessionToken: '' }, date), {
    code: 'invalid_credentials'
  });
});

async function collect(body: string, credentialsOverride: Record<string, string> = credentials) {
  return collectProvider('aws', credentialsOverride, observed, async (input, init) => {
    assert.equal(String(input), url.href);
    assert.equal(init?.redirect, 'manual');
    assert.equal(init?.method, 'POST');
    if (new Headers(init.headers).get('x-amz-target') === 'AWSFreeTierService.GetFreeTierUsage') {
      assert.equal(init.body, '{"maxResults":1000}');
      return new Response('{"freeTierUsages":[]}',{headers:{'content-type':'application/x-amz-json-1.0'}});
    }
    assert.equal(init.body, '{}');
    assert.equal(new Headers(init.headers).get('x-amz-target'), 'AWSFreeTierService.GetAccountPlanState');
    return new Response(body, { headers: { 'content-type': 'application/x-amz-json-1.0' } });
  });
}

test('AWS free-plan credits retain exact USD decimals and real zero through normal collector dispatch', async () => {
  const result = await collect(fixture);
  assert.equal(result.length, 2);
  assert.equal(result[1]?.metricId, 'aws.plan_seconds_remaining');
  assert.equal(result[1]?.value,String((Date.parse('2027-01-31T23:59:59Z')-Date.parse(observed))/1000));
  assert.deepEqual(result[0], {
    metricId: 'aws.free_plan_credits',
    kind: 'balance',
    unit: 'money',
    value: '25.00000000000000001',
    currency: 'USD',
    resourceId: 'account',
    observedAt: observed,
    source: 'api',
    quality: 'actual',
    coverage: 'account',
    completeness: 'complete'
  });
  assert.equal((await collect(fixture.replace('25.00000000000000001', '0')))[0]?.value, '0');
});

test('ineligible, expired, ambiguous or absent credit data cannot produce a balance', async () => {
  for (const body of [
    fixture.replace('"FREE"', '"PAID"'),
    fixture.replace('"ACTIVE"', '"EXPIRED"'),
    fixture.replace('2027-01-31', '2026-01-31'),
    fixture.replace('"USD"', '"EUR"'),
    fixture.replace('25.00000000000000001', '-5'),
    fixture.replace('25.00000000000000001', '"20"'),
    fixture.replace('"accountPlanRemainingCredits"', '"other"')
  ]) {
    await assert.rejects(collect(body), { code: 'invalid_response' });
  }
  await assert.rejects(collect(fixture, { ...credentials, accessKeyId: 'ASIA0000000000000000' }), {
    code: 'invalid_credentials'
  });
});

test('AWS failures preserve the egress boundary and redact upstream details', async () => {
  const cases: readonly [number, Record<string, string>, string][] = [
    [307, { location: 'https://outside.example.test/' }, 'upstream_error'],
    [400, { 'x-amzn-errortype': 'ThrottlingException' }, 'rate_limited'],
    [400, { 'x-amzn-errortype': 'ExpiredTokenException' }, 'unauthorized'],
    [403, {}, 'unauthorized']
  ];
  for (const [status, headers, code] of cases) {
    let calls = 0;
    await assert.rejects(
      collectProvider('aws', credentials, observed, async (input, init) => {
        calls++;
        assert.equal(String(input), url.href);
        assert.equal(init?.redirect, 'manual');
        return new Response('private provider diagnostic', { status, headers });
      }),
      { code, message: code }
    );
    assert.equal(calls, 2);
  }
});

test('AWS JSON 1.0 namespaced errors in the body map to a sanitized credential failure', async () => {
  await assert.rejects(collectProvider('aws', credentials, observed, async () => new Response(JSON.stringify({
    __type:'com.amazon.coral.service#MissingAuthenticationTokenException', message:'private diagnostic'
  }), {status:400,headers:{'content-type':'application/x-amz-json-1.0'}})), {code:'unauthorized',message:'unauthorized'});
});
