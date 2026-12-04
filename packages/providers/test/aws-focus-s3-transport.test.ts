import assert from 'node:assert/strict';
import {test} from 'node:test';
import {getAwsFocusS3Object,headAwsFocusS3Object,validAwsFocusS3Object} from '../../plugin-sdk/src/aws-focus-s3.ts';

const object = {bucket:'billing.example',owner:'123456789012',key:'focus/data/BILLING_PERIOD=2026-10/2026-11-01T00:00:00.000Z+01/part.csv.gz'};
const path = 'https://s3.us-east-1.amazonaws.com/billing.example/focus/data/BILLING_PERIOD%3D2026-10/2026-11-01T00%3A00%3A00.000Z%2B01/part.csv.gz';
const credentials = {accessKeyId:'ASIA0000000000000000',secretAccessKey:'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',sessionToken:'fixture+/='};
const now = () => new Date('2015-08-30T12:36:00Z');
const head = {size:3,etag:'"part-etag"',versionId:"v+/=!'()*"};
const headers = {'content-length':'3',etag:head.etag,'x-amz-version-id':head.versionId,'x-amz-server-side-encryption':'AES256'};
const rangeHeaders = {...headers,'content-range':'bytes 0-2/3'};
const limit = 294912;

test('S3 signs the exact path, version, owner, temporary token, conditional ETag and complete byte range', async () => {
  for (const method of ['HEAD','GET']) {
    let calls = 0;
    const options = {now,fetch:async (input:RequestInfo|URL,init?:RequestInit) => {
      calls++;
      assert.equal(String(input),method === 'HEAD' ? path : path+'?versionId=v%2B%2F%3D%21%27%28%29%2A');
      assert.equal(init?.method,method);
      assert.equal(init?.redirect,'manual');
      assert.equal(init?.cache,'no-store');
      assert.equal(init?.body,undefined);
      assert.ok(init?.signal);
      const h = new Headers(init?.headers);
      assert.equal(h.get('accept-encoding'),'identity');
      assert.equal(h.get('x-amz-expected-bucket-owner'),object.owner);
      assert.equal(h.get('x-amz-security-token'),credentials.sessionToken);
      assert.equal(h.get('x-amz-request-payer'),null);
      assert.equal(h.get('if-match'),method === 'GET' ? head.etag : null);
      assert.equal(h.get('range'),method === 'GET' ? 'bytes=0-2' : null);
      const names = (method === 'GET' ? 'host;if-match;range;' : 'host;')+'x-amz-content-sha256;x-amz-date;x-amz-expected-bucket-owner;x-amz-security-token';
      const signature = method === 'HEAD' ? 'edc10db52e3d5439336f0c4f2774f37c1510a2fb2d6c48dbfe6cf12fafb405a3'
        : '741decbe550fa6fe286803d31652748b0802dc6d9fe86a38fb1b947c03bbe38e';
      assert.equal(h.get('authorization'),'AWS4-HMAC-SHA256 Credential='+credentials.accessKeyId+
        '/20150830/us-east-1/s3/aws4_request, SignedHeaders='+names+', Signature='+signature);
      return method === 'HEAD' ? new Response(null,{headers}) : new Response('abc',{status:206,headers:rangeHeaders});
    }};
    if (method === 'HEAD') assert.deepEqual(await headAwsFocusS3Object(object,credentials,options),head);
    else assert.deepEqual(await getAwsFocusS3Object(object,head,credentials,options),new TextEncoder().encode('abc'));
    assert.equal(calls,1);
  }
});

test('S3 addresses only validated general purpose buckets and literal key segments', () => {
  for (const bucket of ['ab','a'.repeat(64),'xn--billing','upPer','billing..example','192.168.1.2',
    'billing-s3alias','billing--ol-s3','billing.mrap','billing--x-s3','billing--table-s3','sthree-billing','amzn-s3-demo-billing',
    'billing-111111111111-us-east-1-an','billing-123456789012-eu-west-1-an','abc-an','example\n']) {
    assert.equal(validAwsFocusS3Object({...object,bucket}),false,bucket);
  }
  for (const key of ['','/key','key/','a//b','a/./b','a/../b','%2e%2e/key','a%2Fb','#frag','key?versionId=abc',
    'a\\b','a\t','a\n','a'.repeat(1025)]) assert.equal(validAwsFocusS3Object({...object,key}),false,key);
  for (const owner of ['12345678901','１２３４５６７８９０１２',object.owner+'\n']) assert.equal(validAwsFocusS3Object({...object,owner}),false);
  assert.ok(validAwsFocusS3Object({...object,key:'a'.repeat(1024),bucket:'billing-123456789012-us-east-1-an'}));
});

test('S3 rejects malformed arguments before dispatch', async () => {
  let calls = 0;
  const options = {fetch:async () => {calls++; return new Response();}};
  for (const bad of [{...object,key:'../a'},{...object,owner:'*'}]) await assert.rejects(headAwsFocusS3Object(bad,credentials,options),{code:'invalid_manifest'});
  for (const bad of [{...credentials,sessionToken:''},{...credentials,secretAccessKey:'invalid'}]) {
    await assert.rejects(headAwsFocusS3Object(object,bad,options),{code:'invalid_credentials'});
  }
  for (const bad of [{...head,size:0},{...head,size:1.1},{...head,etag:'*'},{...head,versionId:'null'},{...head,versionId:'abc\r\n'}]) {
    await assert.rejects(getAwsFocusS3Object(object,bad,credentials,options),{code:'invalid_response'});
  }
  await assert.rejects(getAwsFocusS3Object(object,{...head,size:limit+1},credentials,options),{code:'response_too_large'});
  assert.equal(calls,0);
});

test('S3 HEAD admits only bounded versioned S3 Standard, SSE-S3, identity-encoded objects', async () => {
  for (const [name,value,code] of [
    ['content-length','','invalid_response'],['content-length','0','invalid_response'],['content-length','3e0','invalid_response'],
    ['content-length',String(limit+1),'response_too_large'],['etag','W/"weak"','invalid_response'],
    ['x-amz-version-id','','invalid_response'],['x-amz-version-id','null','invalid_response'],
    ['x-amz-server-side-encryption','','invalid_response'],['x-amz-server-side-encryption','aws:kms','invalid_response'],
    ['x-amz-storage-class','STANDARD_IA','invalid_response'],['x-amz-storage-class','GLACIER','invalid_response'],
    ['content-encoding','gzip','invalid_response'],['content-range','bytes 0-2/3','invalid_response'],
    ['x-amz-delete-marker','true','invalid_response']
  ]) {
    const h = new Headers(headers);
    if (value) h.set(name!,value); else h.delete(name!);
    await assert.rejects(headAwsFocusS3Object(object,credentials,{fetch:async () => new Response(null,{headers:h})}),{code});
  }
  const largest = {...headers,'content-length':String(limit),'x-amz-storage-class':'STANDARD','content-encoding':'identity'};
  assert.deepEqual(await headAwsFocusS3Object(object,credentials,{fetch:async () => new Response(null,{headers:largest})}),{...head,size:limit});
});

test('S3 GET rejects incomplete ranges and any change of object identity or retrieval metadata', async () => {
  for (const [name,value] of [['content-range',''],['content-range','bytes 0-2/4'],['content-range','bytes 1-3/3'],
    ['content-length','2'],['content-encoding','br'],['etag','"replacement"'],['x-amz-version-id','different'],
    ['x-amz-storage-class','INTELLIGENT_TIERING'],['x-amz-server-side-encryption','aws:kms']]) {
    const h = new Headers(rangeHeaders);
    if (value) h.set(name!,value); else h.delete(name!);
    let canceled = false;
    const body = new ReadableStream({cancel(){canceled=true;}});
    await assert.rejects(getAwsFocusS3Object(object,head,credentials,{fetch:async () => new Response(body,{status:206,headers:h})}),{code:'invalid_response'});
    assert.equal(canceled,true);
  }
  await assert.rejects(getAwsFocusS3Object(object,head,credentials,{fetch:async () => new Response('abc',{headers:rangeHeaders})}),{code:'invalid_response'});
});

test('S3 request failures produce safe categories with no retry or redirect', async () => {
  for (const [status,code] of [[301,'upstream_error'],[403,'unauthorized'],[404,'upstream_error'],[408,'timeout'],
    [412,'upstream_error'],[429,'rate_limited'],[500,'upstream_error'],[503,'rate_limited']] as const) {
    let calls = 0;
    await assert.rejects(headAwsFocusS3Object(object,credentials,{fetch:async () => {
      calls++;
      return new Response('private upstream error',{status,headers:{location:'https://example.com/other'}});
    }}),{code,message:code});
    assert.equal(calls,1);
  }
  await assert.rejects(headAwsFocusS3Object(object,credentials,{fetch:async () => {throw new Error('private transport details');}}),{message:'upstream_error'});
});

test('S3 counts bytes during streaming, including trailing chunks, and cancels on excess', async () => {
  for (const [chunks,code] of [[[2],'invalid_response'],[[3,1],'response_too_large'],[[4],'response_too_large']] as const) {
    let offset = 0;
    let canceled = false;
    const body = new ReadableStream({pull(controller){
      if (offset < chunks.length) controller.enqueue(new Uint8Array(chunks[offset++]!));
      else controller.close();
    },cancel(){canceled=true;}},{highWaterMark:0});
    await assert.rejects(getAwsFocusS3Object(object,head,credentials,{fetch:async () => new Response(body,{status:206,headers:rangeHeaders})}),{code});
    if (code === 'response_too_large') assert.equal(canceled,true);
  }
});

test('S3 respects aborts before dispatch, during fetch and while consuming an unresponsive stream', async () => {
  let calls = 0;
  await assert.rejects(headAwsFocusS3Object(object,credentials,{signal:AbortSignal.abort(),fetch:async () => {calls++;return new Response();}}),{code:'timeout'});
  assert.equal(calls,0);
  for (const stage of ['fetch','stream']) {
    const abort = new AbortController();
    let canceled = false;
    const bytes = getAwsFocusS3Object(object,head,credentials,{signal:abort.signal,fetch:async () => {
      if (stage === 'fetch') {abort.abort(); return new Promise<Response>(()=>{});}
      return new Response(new ReadableStream({pull(){abort.abort();},cancel(){canceled=true;}},{highWaterMark:0}),{headers:rangeHeaders,status:206});
    }});
    await assert.rejects(bytes,{code:'timeout'});
    if (stage === 'stream') assert.equal(canceled,true);
  }
});

test('S3 deadline covers a stalled fetch without an external signal', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  let signal:AbortSignal|undefined;
  const result = headAwsFocusS3Object(object,credentials,{fetch:async (_input,init)=>{
    signal = init?.signal ?? undefined;
    t.mock.timers.tick(8000);
    return new Promise<Response>(()=>{});
  }});
  await assert.rejects(result,{code:'timeout'});
  assert.equal(signal?.aborted,true);
});

test('S3 accepts exactly the hard byte limit across multiple chunks', async () => {
  const size = limit;
  const metadata = {...head,size};
  const h = {...headers,'content-length':String(size),'content-range':'bytes 0-'+(size-1)+'/'+size};
  const body = new ReadableStream({start(controller){
    controller.enqueue(new Uint8Array(size-1));
    controller.enqueue(Uint8Array.of(255));
    controller.close();
  }});
  const bytes = await getAwsFocusS3Object(object,metadata,credentials,{fetch:async () => new Response(body,{status:206,headers:h})});
  assert.equal(bytes.length,limit);
  assert.equal(bytes.at(-1),255);
});

test('S3 honors Retry-After on throttled reads without consuming the upstream body', async t => {
  const current = Date.UTC(2026,11,4);
  const later = current + 120_000;
  t.mock.timers.enable({apis:['Date'],now:current});
  for (const [status,retryAfter,retryAt] of [[429,'120',later],[503,new Date(later).toUTCString(),later],
    [503,'invalid',undefined],[429,'',undefined]] as const) {
    let canceled = false;
    let reads = 0;
    const body = new ReadableStream({pull(){reads++;},cancel(){canceled=true;}},{highWaterMark:0});
    await assert.rejects(getAwsFocusS3Object(object,head,credentials,{fetch:async () => new Response(body,
      {status,headers:retryAfter ? {'retry-after':retryAfter} : {}})}),{code:'rate_limited',retryAt});
    assert.equal(reads,0);
    assert.equal(canceled,true);
  }
});
