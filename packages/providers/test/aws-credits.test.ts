import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { awsSignature, awsAccountPlanRequest } from '../../plugin-sdk/src/aws-freetier.ts';
import { mapProviderQuotaWindows } from '../src/quota-mapping.ts';
import { collectProvider, collectProviderPage } from '../src/index.ts';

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

test('invalid balances, inconsistent active expiry and invalid credentials are rejected', async () => {
  for (const body of [
    fixture.replace('2027-01-31', '2026-01-31'),
    fixture.replace('"USD"', '"EUR"'),
    fixture.replace('25.00000000000000001', '-5'),
    fixture.replace('25.00000000000000001', '"20"'),
    fixture.replace('"2027-01-31T23:59:59Z"', '1801439999'),
    fixture.replace('"ACTIVE"', '"UNKNOWN"')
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

type UsageRead = (token: string | undefined) => unknown;
function awsResponse(payload: unknown) {
  return new Response(JSON.stringify(payload), {headers:{'content-type':'application/x-amz-json-1.0'}});
}
const freePlan = {accountId:'111122223333', accountPlanType:'FREE', accountPlanStatus:'ACTIVE'};
const usedOffer = {service:'AWS Glue', unit:'Obj-Month', usageType:'Catalog-Storage', actualUsageAmount:2.125};

function readPage(plan: unknown, usage: UsageRead) {
  return collectProviderPage('aws', credentials, observed, undefined, async (input, init) => {
    assert.equal(String(input), url.href);
    const body = JSON.parse(String(init?.body));
    const target = new Headers(init?.headers).get('x-amz-target');
    if (target === 'AWSFreeTierService.GetAccountPlanState') {
      assert.deepEqual(body, {});
      return plan instanceof Response ? plan : awsResponse(plan);
    }
    assert.equal(target, 'AWSFreeTierService.GetFreeTierUsage');
    assert.equal(body.maxResults, 1000);
    const payload = usage(body.nextToken);
    return payload instanceof Response ? payload : awsResponse(payload);
  });
}

test('optional free-plan fields are independent and an ineligible plan is a successful empty read', async () => {
  const until = await readPage({...freePlan,accountPlanExpirationDate:'2026-11-30T02:00:03+02:00'}, () => ({freeTierUsages:[]}));
  assert.equal(until.error, undefined);
  assert.deepEqual(until.observations.map(p => [p.metricId,p.value]), [['aws.plan_seconds_remaining','3']]);
  for (const plan of [freePlan,{...freePlan,accountPlanType:'PAID'}, {...freePlan,accountPlanStatus:'NOT_STARTED'},
    {...freePlan,accountPlanStatus:'EXPIRED',accountPlanRemainingCredits:{amount:5,unit:'USD'}}]) {
    const page = await readPage(plan, () => ({freeTierUsages:[usedOffer]}));
    assert.equal(page.error, undefined);
    assert.deepEqual(page.sources, [{id:'account_plan',status:'no_data'}, {id:'free_tier_usage',status:'available'}]);
    assert.deepEqual(page.observations.map(p => [p.metricId,p.value]), [['aws.free_tier_used','2.125']]);
    assert.ok(page.refreshMetricIds?.includes('aws.free_plan_credits'));
  }
});

test('signed usage pages preserve opaque tokens, dimensions, units and source precision across a UTC month', async () => {
  const token = '  +=/"\n opaque ?# ';
  const calls: (string | undefined)[] = [];
  const page = await readPage(freePlan, value => {
    calls.push(value);
    return value === undefined ? {freeTierUsages:[{...usedOffer,limit:3,forecastedUsageAmount:4.625}],nextToken:token}
      : {freeTierUsages:[{service:'AWS Glue',unit:'Request',actualUsageAmount:0,limit:1000}]};
  });
  assert.deepEqual(calls, [undefined,token]);
  assert.equal(page.error, undefined);
  assert.deepEqual(page.observations.map(p => [p.metricId,p.value]), [
    ['aws.free_tier_used','2.125'],['aws.free_tier_limit','3'],['aws.free_tier_remaining','0.875'],['aws.free_tier_forecast','4.625'],
    ['aws.free_tier_used','0'],['aws.free_tier_limit','1000'],['aws.free_tier_remaining','1000']
  ]);
  for (const point of page.observations) {
    assert.equal(point.periodStart,'2026-11-01T00:00:00.000Z');
    assert.equal(point.periodEnd,'2026-12-01T00:00:00.000Z');
    assert.equal(point.coverage,'resource');
    assert.equal(point.quality,point.metricId === 'aws.free_tier_limit' ? 'actual' : 'estimated');
    assert.equal(point.currency,undefined);
  }
  assert.match(page.resources![0]!.name,/AWS Glue/);
  assert.match(page.resources![0]!.name,/Obj-Month/);
  assert.match(page.resources![1]!.name,/Request/);
});

test('a plan failure preserves completed offers, and confirmed empty offers retire stale readings', async () => {
  for (const list of [[usedOffer],[]]) {
    const page = await readPage(new Response(null,{status:403}), () => ({freeTierUsages:list}));
    assert.equal(page.error,'unauthorized');
    assert.ok(page.refreshMetricIds?.includes('aws.free_tier_limit'));
    assert.ok(!page.refreshMetricIds?.includes('aws.free_plan_credits'));
    assert.equal(page.resources?.length,list.length);
    assert.equal(page.observations.length,list.length);
  }
});

test('malformed, repeated and unbounded continuations or duplicated offers never publish a partial inventory', async () => {
  const scenarios: [UsageRead, string, number][] = [
    [() => ({freeTierUsages:[usedOffer],nextToken:''}), 'invalid_response',1],
    [() => ({freeTierUsages:[usedOffer],nextToken:'x'.repeat(8193)}), 'invalid_response',1],
    [() => ({freeTierUsages:[],nextToken:'same'}), 'invalid_response',2],
    [value => ({freeTierUsages:[usedOffer],...(value === undefined ? {nextToken:'last'} : {})}), 'invalid_response',2],
    [value => ({freeTierUsages:[],nextToken:String(Number(value ?? '0') + 1)}), 'response_too_large',7],
    [value => value ? new Response(null,{status:429, headers:{'retry-after':'60'}})
      : {freeTierUsages:[usedOffer],nextToken:'last'}, 'rate_limited',2],
    [() => ({freeTierUsages:[{...usedOffer,limit:'10'}]}), 'invalid_response',1]
  ];
  for (const [usage,expectedError,expectedCalls] of scenarios) {
    let calls = 0;
    const page = await readPage({...freePlan,accountPlanRemainingCredits:{amount:0,unit:'USD'}}, token => {
      calls++;
      assert.ok(calls <= 7);
      return usage(token);
    });
    assert.deepEqual(page.observations.map(p => [p.metricId,p.value]), [['aws.free_plan_credits','0']]);
    assert.equal(page.error,expectedError);
    assert.equal(calls,expectedCalls);
    assert.equal(page.resources,undefined);
    assert.ok(!page.refreshMetricIds?.includes('aws.free_tier_used'));
    if (expectedError === 'rate_limited') assert.ok(page.retryAt);
  }
});

test('documented optional identity fields preserve measured siblings and protect an incomplete inventory', async () => {
  const page = await readPage(freePlan, () => ({freeTierUsages:[
    {...usedOffer,description:'a'.repeat(1024)}, {service:'',unit:'Request',actualUsageAmount:1}
  ]}));
  assert.deepEqual(page.observations.map(p => p.value), ['2.125']);
  assert.equal(page.resources,undefined);
  assert.ok(!page.refreshMetricIds?.includes('aws.free_tier_used'));
});

test('an identifiable offer with no numeric fields still appears in a complete inventory', async () => {
  const page = await readPage(freePlan, () => ({freeTierUsages:[{service:'AWS Glue',unit:'Request'}]}));
  assert.deepEqual(page.observations,[]);
  assert.equal(page.resources?.length,1);
  assert.ok(page.refreshMetricIds?.includes('aws.free_tier_used'));
});

test('MTD utilization uses the AWS estimate and the limit for the same offer, excluding forecasts', async () => {
  const page = await readPage({...freePlan,accountPlanRemainingCredits:{unit:'USD',amount:0}}, () => ({freeTierUsages:[
    {...usedOffer,limit:3,forecastedUsageAmount:4.625}, {service:'AWS Glue',unit:'Request',limit:1000}
  ]}));
  const used = page.observations.find(p => p.metricId === 'aws.free_tier_used')!;
  assert.equal(used.quality,'estimated');
  const windows = mapProviderQuotaWindows('aws','connection',page.observations);
  assert.deepEqual(windows.map(w => [w.used,w.limit,w.scopeId,w.quality,w.kind]),
    [['2.125','3',used.resourceId,'estimated','free_tier']]);
});

test('each region keeps its own offer and remaining allowance is bounded at zero', async () => {
  const offer = {service:'EC2',unit:'Hrs',usageType:'BoxUsage',limit:4};
  const page = await readPage(freePlan, () => ({freeTierUsages:[
    {...offer,region:'us-east-1',actualUsageAmount:3.875},
    {...offer,region:'eu-west-1',actualUsageAmount:4},
    {...offer,region:'us-west-1',actualUsageAmount:5}
  ]}));
  const remaining = page.observations.filter(p => p.metricId === 'aws.free_tier_remaining');
  assert.deepEqual(remaining.map(p => p.value),['0.125','0','0']);
  assert.equal(new Set(remaining.map(p => p.resourceId)).size,3);
  assert.match(remaining[0]!.resourceId,/EC2\/Hrs/);
});
