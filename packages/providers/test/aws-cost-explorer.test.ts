import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  awsCostExplorerInput, readAwsCostExplorer, type AwsCostExplorerInput
} from '../aws/cost-explorer.ts';

const now = new Date('2026-12-04T00:30:00Z');
const credentials = {accessKeyId:'ASIA' + 'A'.repeat(16),secretAccessKey:'s'.repeat(40),sessionToken:'session'};
const input: AwsCostExplorerInput = {from:'2026-11-30',to:'2026-12-02',grouping:'total'};
const period = {Start:'2026-11-30', End:'2026-12-01'};
const contentType = 'application/x-amz-json-1.1';
function response(payload: unknown, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload),{status,headers:{'content-type':contentType,...headers}});
}
function metric(amount: string, unit = 'USD') {
  return {UnblendedCost:{Amount:amount,Unit:unit}};
}
function group(name: string, amount: string) {
  return {Keys:[name],Metrics:metric(amount)};
}
function read(fetcher: typeof fetch, grouping: AwsCostExplorerInput['grouping'] = 'total') {
  return readAwsCostExplorer(credentials,{...input,grouping},{now,fetcher});
}

test('manual Cost Explorer signs only the primary billing view with a closed exclusive end', async () => {
  const report = await read(async (url,init) => {
    assert.equal(String(url),'https://ce.us-east-1.amazonaws.com/');
    assert.equal(init?.method,'POST');
    assert.equal(init?.redirect,'manual');
    assert.equal(init?.credentials,'omit');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('content-type'),contentType);
    assert.equal(headers.get('x-amz-target'),'AWSInsightsIndexService.GetCostAndUsage');
    assert.equal(headers.get('x-amz-security-token'),'session');
    assert.match(headers.get('authorization')!,/20261204\/us-east-1\/ce\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target, Signature=[0-9a-f]{64}$/);
    assert.deepEqual(JSON.parse(String(init?.body)),{
      TimePeriod:{Start:input.from,End:'2026-12-03'},Granularity:'DAILY',Metrics:['UnblendedCost']
    });
    return response({ResultsByTime:[
      {TimePeriod:period,Groups:[],Total:metric('-0.000000000000000001'),Estimated:true},
      {TimePeriod:{Start:'2026-12-01',End:'2026-12-02'},Total:metric('0')},
      {TimePeriod:{Start:'2026-12-02',End:'2026-12-03'},Total:{}}
    ]});
  });
  assert.deepEqual(report,{...input,requestCount:1,days:[
    {date:period.Start,estimated:true,amounts:[{service:null,currency:'USD',amount:'-0.000000000000000001'}]},
    {date:'2026-12-01',estimated:null,amounts:[{service:null,currency:'USD',amount:'0'}]},
    {date:'2026-12-02',estimated:null,amounts:[]}
  ]});
});

for (const grouping of ['service','usage-service'] as const) {
  test(grouping + ' keeps the approved scope on each page and in the normalized report',async () => {
    const requests: unknown[] = [];
    const token = 'cursor /= +';
    const signatures: string[] = [];
    const report = await read(async (_url,init) => {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      signatures.push(new Headers(init?.headers).get('authorization')!);
      const first = requests.length === 1;
      return response({GroupDefinitions:[{Type:'DIMENSION',Key:'SERVICE'}],ResultsByTime:[{
        TimePeriod:period,Estimated:false,Total:{},Groups:[
          first ? group('AWS Lambda','-1.25') : {Keys:['Amazon EC2'],Metrics:metric('0','EUR')}
        ]
      }],...(first ? {NextPageToken:token} : {})});
    },grouping);
    const expected = {
      TimePeriod:{Start:input.from,End:'2026-12-03'},Granularity:'DAILY',Metrics:['UnblendedCost'],
      GroupBy:[{Type:'DIMENSION',Key:'SERVICE'}],
      ...(grouping === 'usage-service' ? {Filter:{Dimensions:{Key:'RECORD_TYPE',Values:['Usage']}}} : {})
    };
    assert.deepEqual(requests,[expected,{...expected,NextPageToken:token}]);
    assert.notEqual(signatures[0],signatures[1]);
    assert.equal(report.grouping,grouping);
    assert.equal(report.requestCount,2);
    assert.deepEqual(report.days,[{date:period.Start,estimated:false,amounts:[
      {service:'AWS Lambda',amount:'-1.25',currency:'USD'},{service:'Amazon EC2',amount:'0',currency:'EUR'}
    ]},{date:'2026-12-01',estimated:null,amounts:[]},{date:'2026-12-02',estimated:null,amounts:[]}]);
  });
}

test('date window and grouping reject malformed requests before a charge can occur',async () => {
  let calls=0;
  for (const [from,to,grouping] of [
    ['2026-11-31',input.to,'total'],[input.from,'2026-12-04','service'],['2026-10-01',input.to,'total'],
    [input.to,input.from,'total'],['2025-10-31','2025-10-31','total'],[input.from,input.to,'account']
  ]) {
    assert.throws(()=>awsCostExplorerInput(from,to,grouping,now));
    await assert.rejects(readAwsCostExplorer(credentials,{from,to,grouping} as AwsCostExplorerInput,{now,fetcher:async()=>{
      calls++; return response({});
    }}));
  }
  assert.equal(calls,0);
  assert.deepEqual(awsCostExplorerInput('2026-10-02',input.to,'total',now),{...input,from:'2026-10-02'});
  assert.deepEqual(awsCostExplorerInput('2025-11-01','2025-12-01','total',now),
    {from:'2025-11-01',to:'2025-12-01',grouping:'total'});
});

test('repeated or oversized cursors and a fourth page fail without publishing partial costs',async () => {
  for (const [makeToken,expectedCalls,code] of [
    [()=>'again',2,'invalid_response'],[()=>'X'.repeat(8193),1,'invalid_response'],[(n:number)=>String(n),3,'response_too_large']
  ] as const) {
    let calls=0;
    await assert.rejects(read(async()=>response({ResultsByTime:[],NextPageToken:makeToken(++calls)})),{code});
    assert.equal(calls,expectedCalls);
  }
});

test('wrong grouping, malformed values and conflicting repeated observations fail closed',async () => {
  const good = {TimePeriod:period,Groups:[group('S3','1')],Total:{}};
  for (const payload of [
    {ResultsByTime:[good,good]},
    {ResultsByTime:[{...good,Estimated:true},{...good,Estimated:false,Groups:[]}]},
    {ResultsByTime:[{...good,Total:metric('1')}]},
    {ResultsByTime:[{...good,TimePeriod:{Start:period.Start,End:'2026-12-03'}}]},
    {ResultsByTime:[{...good,Groups:[{Keys:['A','B'],Metrics:metric('1')}]}]},
    {ResultsByTime:[{...good,Groups:[{Keys:['A'],Metrics:metric('1','N/A')}]}]},
    {ResultsByTime:[{...good,Groups:[{Keys:['A'],Metrics:{UnblendedCost:{Unit:'USD',Amount:null}}}]}]},
    {ResultsByTime:[{...good,Groups:[{Keys:['A'],Metrics:{UnblendedCost:{Unit:'USD',Amount:1}}}]}]},
    {GroupDefinitions:[{Type:'DIMENSION',Key:'REGION'}],ResultsByTime:[good]}
  ]) await assert.rejects(read(async()=>response(payload),'service'),{code:'invalid_response'});
});

test('typed AWS errors, 429s, partial responses and redirects are sanitized without retries', async () => {
  const retry='Sat, 01 Dec 2029 00:00:00 GMT';
  for (const [status,error,headers,code] of [
    [400,{__type:'com.amazon#LimitExceededException'},{'retry-after':retry},'rate_limited'],
    [400,{code:'com.amazon#LimitExceededException:https://internal/#fragment'},{'retry-after':retry},'rate_limited'],
    [400,{}, {'x-amzn-errortype':'LimitExceededException:detail','retry-after':retry},'rate_limited'],
    [429,{}, {'retry-after':retry},'rate_limited'],
    [400,{__type:'InvalidNextTokenException'}, {},'unsupported_cursor'],
    [400,{__type:'DataUnavailableException'}, {},'upstream_error'],
    [403,{message:'private diagnostic'}, {},'unauthorized'],
    [408,{}, {},'timeout'],
    [307,{}, {location:'https://outside.example/'},'upstream_error'],
    [206,{ResultsByTime:[]}, {},'invalid_response']
  ] as const) {
    let calls=0;
    await assert.rejects(read(async()=>{calls++;return response(error,status,headers)}),{
      code,message:code,...(code==='rate_limited'?{retryAt:Date.parse(retry)}:{})
    });
    assert.equal(calls,1);
  }
});

test('aborted requests, duplicate JSON keys and oversized bodies never produce cost results',async () => {
  let calls=0;
  await assert.rejects(readAwsCostExplorer(credentials,input,{now,signal:AbortSignal.abort(),fetcher:async()=>{
    calls++;return response({});
  }}),{code:'timeout'});
  assert.equal(calls,0);
  await assert.rejects(read(async()=>new Response('{"ResultsByTime":[],"ResultsByTime":[]}',
    {headers:{'content-type':contentType}})),{code:'invalid_response'});
  await assert.rejects(read(async()=>response({padding:'x'.repeat(256*1024),ResultsByTime:[]})),{code:'response_too_large'});
});

test('AWS optional total and group fields preserve missing evidence for a dated period',async () => {
  for (const grouping of ['service','total'] as const) {
    const report = await read(async()=>response({ResultsByTime:[{TimePeriod:period,Estimated:true}]}),grouping);
    assert.deepEqual(report.days[0],{date:period.Start,estimated:true,amounts:[]});
  }
});

test('omitted group metrics contribute no amount and malformed present metrics fail',async () => {
  const row = {TimePeriod:period,Groups:[{Keys:['Missing']},group('Present','0')]};
  const report = await read(async()=>response({ResultsByTime:[row]}),'service');
  assert.deepEqual(report.days[0]?.amounts,[{service:'Present',amount:'0',currency:'USD'}]);
  assert.deepEqual(report.days[0]?.missingServices,['Missing']);
  await assert.rejects(read(async()=>response({ResultsByTime:[{...row,Groups:[{Keys:['Missing'],Metrics:null}]}]}),'service'),
    {code:'invalid_response'});
});

test('incomplete MetricValue fields preserve missing evidence while validating reported siblings',async () => {
  for (const metricValue of [{Amount:'-2'}, {Unit:'EUR'}, {}]) {
    const report = await read(async()=>response({ResultsByTime:[{TimePeriod:period,Total:{UnblendedCost:metricValue}}]}));
    assert.deepEqual(report.days[0]?.amounts,[]);
  }
  for (const metricValue of [{Amount:'unavailable'}, {Unit:'N/A'}, {Amount:null}, {Unit:null}]) {
    await assert.rejects(read(async()=>response({ResultsByTime:[{TimePeriod:period,Total:{UnblendedCost:metricValue}}]})),
      {code:'invalid_response'});
  }
});

const usageTypeDefinitions = [{Type:'DIMENSION',Key:'SERVICE'},{Type:'DIMENSION',Key:'USAGE_TYPE'}];

test('usage type pages sign only the approved scope and preserve exact service/type cells',async () => {
  const requests: unknown[] = [];
  const headers: Headers[] = [];
  const urls: string[] = [];
  const pages = [
    {GroupDefinitions:usageTypeDefinitions,NextPageToken:'more',
      ResultsByTime:[{TimePeriod:period,Estimated:true,Groups:[
        {Keys:['EC2','Requests'],Metrics:metric('-0.000000000000000001')},
        {Keys:['EC2',''],Metrics:metric('0','JPY')},
        {Keys:['Lambda','']},
      ]}]},
    {ResultsByTime:[{TimePeriod:period,Estimated:true,Groups:[
      {Keys:['Lambda','Requests'],Metrics:metric('9007199254740993.01','EUR')},
      {Keys:['EC2','Compute'],Metrics:{UnblendedCost:{Unit:'USD'}}},
      {Keys:['EC2','Storage'],Metrics:{UnblendedCost:{Amount:'2'}}}
    ]}]}
  ];
  const report = await read(async (url,init) => {
    urls.push(String(url));
    headers.push(new Headers(init?.headers));
    requests.push(JSON.parse(String(init?.body)));
    return response(pages[requests.length-1]);
  },'usage-service-type');
  const expected = {TimePeriod:{Start:input.from,End:'2026-12-03'},Granularity:'DAILY',Metrics:['UnblendedCost'],
    GroupBy:usageTypeDefinitions,Filter:{Dimensions:{Key:'RECORD_TYPE',Values:['Usage']}}};
  assert.deepEqual(requests,[expected,{...expected,NextPageToken:'more'}]);
  assert.deepEqual(urls,Array(2).fill('https://ce.us-east-1.amazonaws.com/'));
  for (const page of headers) {
    assert.equal(page.get('x-amz-target'),'AWSInsightsIndexService.GetCostAndUsage');
    assert.match(page.get('authorization')!,/20261204\/us-east-1\/ce\/aws4_request/);
  }
  assert.notEqual(headers[0]!.get('authorization'),headers[1]!.get('authorization'));
  assert.deepEqual(report,{...input,grouping:'usage-service-type',requestCount:2,days:[
    {date:period.Start,estimated:true,amounts:[
      {service:'EC2',usageType:'Requests',amount:'-0.000000000000000001',currency:'USD'},
      {service:'EC2',usageType:'',amount:'0',currency:'JPY'},
      {service:'Lambda',usageType:'Requests',amount:'9007199254740993.01',currency:'EUR'}
    ],missingUsageTypes:[{service:'Lambda',usageType:''},{service:'EC2',usageType:'Compute'},
      {service:'EC2',usageType:'Storage'}]},
    {date:'2026-12-01',estimated:null,amounts:[]},{date:'2026-12-02',estimated:null,amounts:[]}
  ]});
});

test('usage type scope rejects mismatched definitions and incomplete or malformed keys before another page',async () => {
  for (const [definitions,keys] of [
    [usageTypeDefinitions.slice(0,1),['EC2','Requests']],[[...usageTypeDefinitions].reverse(),['EC2','Requests']],
    [[usageTypeDefinitions[0],{Type:'TAG',Key:'USAGE_TYPE'}],['EC2','Requests']],
    [usageTypeDefinitions,['EC2']],[usageTypeDefinitions,['EC2','', 'extra']],[usageTypeDefinitions,['','Requests']],
    [usageTypeDefinitions,['EC2',null]],[usageTypeDefinitions,['EC2','bad\nkey']],
    [usageTypeDefinitions,['EC2','\ud800']],[usageTypeDefinitions,[4,'Requests']],
  ]) {
    let calls = 0;
    await assert.rejects(read(async () => {
      calls++;
      return response({GroupDefinitions:definitions,NextPageToken:'continue',ResultsByTime:[
        {TimePeriod:period,Groups:[{Keys:keys,Metrics:metric('1')}]}
      ]});
    },'usage-service-type'),{code:'invalid_response'});
    assert.equal(calls,1);
  }
});

test('usage type pages reject a repeated pair even when its first observation lacked a metric',async () => {
  let calls = 0;
  await assert.rejects(read(async () => {
    calls++;
    return response({GroupDefinitions:usageTypeDefinitions,NextPageToken:'page'+calls,ResultsByTime:[{
      TimePeriod:period,Groups:[{Keys:['S3',''],...(calls===1 ? {} : {Metrics:metric('0')})}]
    }]});
  },'usage-service-type'),{code:'invalid_response'});
  assert.equal(calls,2);
});

test('usage type pagination stops at the approved three requests without publishing partial data',async () => {
  let calls = 0;
  await assert.rejects(read(async () => response({ResultsByTime:[],NextPageToken:String(++calls)}),
    'usage-service-type'),{code:'response_too_large'});
  assert.equal(calls,3);
});

test('usage type budget counts missing and blank groups across dates and pages before another charge',async () => {
  const nextPeriod = {Start:'2026-12-01',End:'2026-12-02'};
  for (const extraGroup of [false,true]) {
    let calls = 0;
    const readReport = read(async () => {
      calls++;
      if (calls > 2) throw new Error('unexpected request');
      const groups = Array.from({length:600},(_,i) => ({Keys:['S'+i,''],Metrics:metric('0')}));
      return response({ResultsByTime:[{TimePeriod:calls===1 ? period : nextPeriod,
        Groups:extraGroup && calls===2 ? [...groups,{Keys:['EC2','Compute']}] : groups}],
        ...(calls===1 || extraGroup ? {NextPageToken:'page'+calls} : {})});
    },'usage-service-type');
    if (extraGroup) await assert.rejects(readReport,{code:'response_too_large'});
    else {
      const report = await readReport;
      assert.deepEqual(report.days.map(day=>day.amounts.length),[600,600,0]);
    }
    assert.equal(calls,2);
  }
});

test('an oversized first usage type page does not dispatch its continuation',async () => {
  let calls = 0;
  await assert.rejects(read(async () => {
    calls++;
    return response({ResultsByTime:[{TimePeriod:period,Groups:Array.from({length:1201},(_,i)=>({Keys:['EC2',String(i)]}))}],
      NextPageToken:'more'});
  },'usage-service-type'),{code:'response_too_large'});
  assert.equal(calls,1);
});
