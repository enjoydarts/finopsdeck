import assert from 'node:assert/strict'
import {test} from 'node:test'
import {findProvider} from '../src/catalog.ts'
import {openAiCostBreakdownRange, readOpenAiCostBreakdown, type OpenAiCostGrouping} from '../openai/cost-breakdown.ts'

const provider = findProvider('openai')!
const credentials = {apiKey:'synthetic-costs-fixture'}
const now = new Date('2026-12-03T03:15:00Z')
const range = {from:'2026-11-28',to:'2026-12-01'}
const start = Date.parse(range.from) / 1000
const day = 86_400
const cost = (value:unknown, currency='usd', fields:Record<string,unknown>={}) =>
  ({object:'organization.costs.result',amount:{value,currency},...fields})
const bucket = (index:number, results:unknown[]) =>
  ({object:'bucket',start_time:start + index*day,end_time:start + (index+1)*day,results})
const page = (data:unknown[],next_page:string|null=null) => ({object:'page',data,has_more:next_page!==null,next_page})

function read(responses:unknown[], grouping:OpenAiCostGrouping='project_id') {
  const calls:URL[] = []
  const result = readOpenAiCostBreakdown(provider,credentials,range,grouping,{now,fetcher:async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin+url.pathname,'https://api.openai.com/v1/organization/costs')
    assert.equal(init?.method,'GET')
    assert.equal(init.redirect,'manual')
    assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+credentials.apiKey)
    const response=responses[calls.length]
    calls.push(url)
    return response instanceof Response ? response : Response.json(response)
  }})
  return {calls,result}
}

test('requires 1–31 complete UTC calendar days, including across leap days and at midnight',() => {
  assert.deepEqual(openAiCostBreakdownRange('2024-02-29','2024-03-30',now),{from:'2024-02-29',to:'2024-03-30'})
  assert.deepEqual(openAiCostBreakdownRange('2026-12-02','2026-12-02',new Date('2026-12-03T00:00Z')),{from:'2026-12-02',to:'2026-12-02'})
  for (const [from,to] of [['2026-11-01','2026-12-02'],['2026-11-02','2026-11-01'],['2026-02-29','2026-03-01'],
    ['2026-12-01','2026-12-03'],['2026-2-1','2026-02-02'],[null,'2026-02-01']])
    assert.equal(openAiCostBreakdownRange(from,to,now),null)
})

test('rejects invalid origins, grouping, credentials and date ranges before making any requests',async () => {
  let calls=0
  const options={now,fetcher:async () => { calls++; return Response.json(page([])) }}
  for (const allowedOrigins of [['https://elsewhere.test'],[...provider.allowedOrigins,'https://elsewhere.test']])
    await assert.rejects(readOpenAiCostBreakdown({...provider,allowedOrigins},credentials,range,'line_item',options),{code:'invalid_manifest'})
  await assert.rejects(readOpenAiCostBreakdown(provider,{},range,'project_id',options),{code:'invalid_credentials'})
  await assert.rejects(readOpenAiCostBreakdown(provider,credentials,range,'user_id' as OpenAiCostGrouping,options))
  await assert.rejects(readOpenAiCostBreakdown(provider,credentials,{...range,to:'2026-12-03'},'project_id',options),{code:'invalid_timestamp'})
  assert.equal(calls,0)
})

test('compares exact signed costs for each UTC day and currency and preserves explicit zero, unknown and unattributed',async () => {
  const opaque='+/fragment?&new=etc#'
  const {result,calls}=read([
    page([bucket(0,[cost(JSON.rawJSON('9007199254740993.02'))]),bucket(1,[cost(0,'eur')])],opaque),page([bucket(3,[cost(-1)])]),
    page([bucket(0,[cost(JSON.rawJSON('9007199254740993.03'),'usd',{project_id:'proj-1'}),cost(-0.01,'usd',{project_id:null})])],opaque),
    page([bucket(1,[cost(0,'jpy',{project_id:'proj-1'})]),bucket(3,[cost(-0.75,'usd',{project_id:'proj-2'})])])
  ])
  const report=await result
  assert.equal(report.breakdownError,null)
  assert.equal(report.grouping,'project_id')
  assert.equal(report.readAt,now.toISOString())
  assert.deepEqual(report.days.map(d=>[d.day,d.currencies.map(c=>[c.currency,c.total,c.groupedTotal,c.difference,c.status])]),[
    ['2026-11-28',[['USD','9007199254740993.02','9007199254740993.02','0','matched']]],
    ['2026-11-29',[['EUR','0',null,null,'missing-breakdown'],['JPY',null,'0',null,'missing-total']]],
    ['2026-11-30',[]],['2026-12-01',[['USD','-1','-0.75','-0.25','different']]]
  ])
  assert.deepEqual(report.days[0]!.currencies[0]!.groups.find(g=>g.name===null),{name:null,amount:'-0.01',quantity:null,quantityUnit:null})
  assert.deepEqual(calls.map(u=>[u.searchParams.get('group_by'),u.searchParams.get('page')]),[[null,null],[null,opaque],['project_id',null],['project_id',opaque]])
  for(const u of calls) {
    assert.equal(u.searchParams.get('start_time'),String(start))
    assert.equal(u.searchParams.get('end_time'),String(start+4*day))
    assert.equal(u.searchParams.get('limit'),'4')
    assert.equal(u.searchParams.get('bucket_width'),'1d')
    assert.ok([...u.searchParams.keys()].every(k=>['group_by','start_time','end_time','bucket_width','limit','page'].includes(k)))
  }
})

test('exposes only documented, reported quantity-unit pairs on line items, independently of money',async () => {
  const rows=[cost(2,'usd',{line_item:'input',quantity:0,quantity_unit:'tokens'}),
    cost(1,'usd',{line_item:'storage',quantity:0.0125,quantity_unit:'gibibyte_hours'}),
    cost(3,'usd',{line_item:'other',quantity:1,quantity_unit:'new_unit'}),
    cost(0,'usd',{line_item:'mixed',quantity:10,quantity_unit:null})]
  const report=await read([page([bucket(0,[cost(6)])]),page([bucket(0,rows)])],'line_item').result
  assert.equal(report.days[0]!.currencies[0]!.status,'matched')
  assert.deepEqual(report.days[0]!.currencies[0]!.groups.map(g=>[g.name,g.quantity,g.quantityUnit]).sort(),[
    ['input','0','tokens'],['mixed',null,null],['other',null,null],['storage','0.0125','gibibyte_hours']])
})

test('preserves the model and billed token category in the documented line item response',async () => {
  const baseline=cost(0.06,'usd',{line_item:null,model:null,token_type:null,project_id:null,
    api_key_id:null,quantity:null,quantity_unit:null})
  const lineItem=cost(0.06,'usd',{line_item:'gpt-6.2-astra, input_tokens',model:'gpt-6.2-astra',token_type:'input',
    project_id:null,api_key_id:null,quantity:10000,quantity_unit:'tokens'})
  const report=await read([page([bucket(0,[baseline])]),page([bucket(0,[lineItem])])],'line_item').result
  assert.equal(report.breakdownError,null)
  assert.deepEqual(report.days[0]!.currencies,[{
    currency:'USD',total:'0.06',groupedTotal:'0.06',difference:'0',status:'matched',
    groups:[{name:'gpt-6.2-astra, input_tokens',amount:'0.06',model:'gpt-6.2-astra',tokenType:'input',
      quantity:'10000',quantityUnit:'tokens'}]
  }])
})

test('groups reported costs by the official API source and reconciles each currency',async () => {
  const {result,calls}=read([
    page([bucket(0,[cost(JSON.rawJSON('3.000000000000000001')),cost(0,'eur')])]),
    page([bucket(0,[cost(JSON.rawJSON('3.250000000000000002'),'usd',{api_source:'agents_api'}),
      cost(JSON.rawJSON('-0.250000000000000001'),'usd',{api_source:'unlabeled'}),cost(0,'eur',{api_source:'unlabeled'})])])
  ],'api_source')
  const report=await result
  assert.deepEqual(calls.map(call=>call.searchParams.get('group_by')),[null,'api_source'])
  assert.equal(report.breakdownError,null)
  assert.deepEqual(report.days[0]!.currencies.map(({currency,total,difference,groups})=>
    [currency,total,difference,groups.map(({name,amount})=>[name,amount])]),[
    ['EUR','0','0',[['unlabeled','0']]],
    ['USD','3.000000000000000001','0',[['agents_api','3.250000000000000002'],['unlabeled','-0.250000000000000001']]]
  ])
})

test('withholds API source detail on unknown, omitted, duplicate or cross-dimension source rows',async () => {
  for (const rows of [
    [cost(3)], [cost(3,'usd',{api_source:null})], [cost(3,'usd',{api_source:'unreviewed'})],
    [cost(3,'usd',{api_source:'agents_api',user_id:'unexpected'})],
    [cost(2,'usd',{api_source:'agents_api'}),cost(1,'usd',{api_source:'agents_api'})]
  ]) {
    const report=await read([page([bucket(0,[cost(3)])]),page([bucket(0,rows)])],'api_source').result
    assert.equal(report.breakdownError?.code,'invalid_response')
    assert.deepEqual(report.days[0]!.currencies[0],{currency:'USD',total:'3',groupedTotal:null,difference:null,status:'missing-breakdown',groups:[]})
  }
})

test('reconciles the official completion windows and keeps the grouping across pages',async () => {
  const cursor='window-cursor'
  const {result,calls}=read([
    page([bucket(0,[cost(6,'usd',{completion_window:null})]),bucket(1,[cost(0,'eur')])]),
    page([bucket(0,[cost(1.25,'usd',{completion_window:'2h'}),cost(5,'usd',{completion_window:'8h'}),
      cost(-0.25,'usd',{completion_window:'unlabeled'})])],cursor),
    page([bucket(1,[cost(0,'eur',{completion_window:'unlabeled'})])])
  ],'completion_window')
  const report=await result
  assert.equal(report.breakdownError,null)
  assert.deepEqual(calls.map(call=>[call.searchParams.get('group_by'),call.searchParams.get('page')]),[
    [null,null],['completion_window',null],['completion_window',cursor]
  ])
  assert.deepEqual(report.days.slice(0,2).map(({currencies})=>currencies),[[{
    currency:'USD',total:'6',groupedTotal:'6',difference:'0',status:'matched',groups:[
      {name:'2h',amount:'1.25',quantity:null,quantityUnit:null},
      {name:'8h',amount:'5',quantity:null,quantityUnit:null},
      {name:'unlabeled',amount:'-0.25',quantity:null,quantityUnit:null}
    ]
  }],[{
    currency:'EUR',total:'0',groupedTotal:'0',difference:'0',status:'matched',
    groups:[{name:'unlabeled',amount:'0',quantity:null,quantityUnit:null}]
  }]])
})

test('withholds omitted or null completion windows for the affected UTC day and currency',async () => {
  const report=await read([
    page([bucket(0,[cost(3),cost(2,'eur')]),bucket(1,[cost(3),cost(2,'eur')]),bucket(2,[cost(4)])]),
    page([bucket(0,[cost(3,'usd',{completion_window:'2h'}),cost(0),cost(2,'eur',{completion_window:'8h'})]),
      bucket(1,[cost(2,'eur',{completion_window:null}),cost(0,'eur',{completion_window:'unlabeled'}),
        cost(3,'usd',{completion_window:'2h'}),cost(1,'cad',{completion_window:null})]),
      bucket(2,[cost(4,'usd',{completion_window:null})])])
  ],'completion_window').result
  assert.equal(report.breakdownError,null)
  assert.deepEqual(report.days.slice(0,3).map(({currencies})=>currencies.map(
    ({currency,total,groupedTotal,difference,status,groups})=>[currency,total,groupedTotal,difference,status,groups.map(g=>g.name)])),[
    [['EUR','2','2','0','matched',['8h']],['USD','3',null,null,'missing-breakdown',[]]],
    [['CAD',null,null,null,'missing-total',[]],['EUR','2',null,null,'missing-breakdown',[]],['USD','3','3','0','matched',['2h']]],
    [['USD','4',null,null,'missing-breakdown',[]]]
  ])
})

test('rejects unknown, duplicate or cross-dimension completion window labels',async () => {
  const baseline=page([bucket(0,[cost(3)])])
  for (const rows of [
    [cost(3,'usd',{completion_window:'24h'})],
    [cost(3,'usd',{completion_window:2})],
    [cost(2,'usd',{completion_window:'2h'}),cost(1,'usd',{completion_window:'2h'})],
    [cost(3,'usd',{completion_window:'8h',api_source:'agents_api'})]
  ]) {
    const report=await read([baseline,page([bucket(0,rows)])],'completion_window').result
    assert.equal(report.breakdownError?.code,'invalid_response')
    assert.deepEqual(report.days[0]!.currencies[0],{currency:'USD',total:'3',groupedTotal:null,difference:null,status:'missing-breakdown',groups:[]})
  }

  const project=(completion_window:unknown)=>page([bucket(0,[cost(3,'usd',{project_id:'project',completion_window})])])
  const invalid=await read([baseline,project('2h')]).result
  assert.equal(invalid.breakdownError?.code,'invalid_response')
  const valid=await read([baseline,project(null)]).result
  assert.equal(valid.breakdownError,null)
  assert.equal(valid.days[0]!.currencies[0]!.status,'matched')
  await assert.rejects(read([page([bucket(0,[cost(3,'usd',{completion_window:'8h'})])])]).result,{code:'invalid_response'})
})

test('allows optional metadata and future token categories without inferring values from line item names',async () => {
  const rows=[
    cost(1,'usd',{line_item:'model-linked charge',model:'gpt-6.2-astra',token_type:null}),
    cost(2,'usd',{line_item:'new billed product',model:null,token_type:'future_token_category'}),
    cost(3,'usd',{line_item:'gpt-6.2-astra, output_tokens'}),
    cost(4,'usd',{line_item:null,model:null,token_type:null})
  ]
  const report=await read([page([bucket(0,[cost(10)])]),page([bucket(0,rows)])],'line_item').result
  assert.equal(report.breakdownError,null)
  assert.deepEqual(report.days[0]!.currencies[0]!.groups,[
    {name:'model-linked charge',amount:'1',quantity:null,quantityUnit:null,model:'gpt-6.2-astra'},
    {name:'new billed product',amount:'2',quantity:null,quantityUnit:null,tokenType:'future_token_category'},
    {name:'gpt-6.2-astra, output_tokens',amount:'3',quantity:null,quantityUnit:null},
    {name:null,amount:'4',quantity:null,quantityUnit:null}
  ])
})

test('rejects non-null model and token categories outside named line items',async () => {
  for (const fields of [{model:'gpt-6.2-astra'},{token_type:'input'}]) {
    await assert.rejects(read([page([bucket(0,[cost(1,'usd',fields)])])]).result,{code:'invalid_response'})
    for (const [grouping,group] of [['project_id','project'],['line_item',null]] as const) {
      const report=await read([page([bucket(0,[cost(1)])]),
        page([bucket(0,[cost(1,'usd',{[grouping]:group,...fields})])])],grouping).result
      assert.equal(report.breakdownError?.code,'invalid_response')
      assert.deepEqual(report.days[0]!.currencies[0]!.groups,[])
    }
  }
  const report=await read([page([bucket(0,[cost(1)])]),
    page([bucket(0,[cost(1,'usd',{project_id:'project',model:null,token_type:null})])])]).result
  assert.equal(report.breakdownError,null)
  assert.deepEqual(report.days[0]!.currencies[0]!.groups,[{name:'project',amount:'1',quantity:null,quantityUnit:null}])
})

test('rejects invalid line item metadata and duplicate names with differing metadata',async () => {
  const baseline=page([bucket(0,[cost(1)])])
  for (const key of ['model','token_type']) {
    for (const value of [false,{},'', ' ', 'input\noutput', 'input\x7foutput', 'a'.repeat(513)]) {
      const report=await read([baseline,page([bucket(0,[cost(1,'usd',{line_item:'charge',[key]:value})])])],
        'line_item').result
      assert.equal(report.breakdownError?.code,'invalid_response',key+' '+JSON.stringify(value))
    }
  }
  const report=await read([baseline,page([bucket(0,[
    cost(0.5,'usd',{line_item:'charge',model:'gpt-6.2-astra',token_type:'input'}),
    cost(0.5,'usd',{line_item:'charge',model:'gpt-6.2-astra',token_type:'output'})
  ])])],'line_item').result
  assert.equal(report.breakdownError?.code,'invalid_response')
  assert.deepEqual(report.days[0]!.currencies[0]!.groups,[])
})

test('discards every partial grouped row for bad buckets, dimensions, amounts, currencies, cursors or ambiguous duplicates',async () => {
  const grouped=cost(1,'usd',{project_id:'project'})
  for (const bad of [
    page([bucket(0,[grouped])]),page([bucket(-1,[grouped])]),page([{...bucket(1,[grouped]),end_time:start+day+1}]),
    page([bucket(1,[cost(1)])]),page([bucket(1,[grouped,grouped])]),
    ...['line_item','user_id','api_source','api_key_id','model'].map(k=>page([bucket(1,[{...grouped,[k]:'unexpected'}])])),
    page([bucket(1,[cost(null,'usd',{project_id:null})])]),page([bucket(1,[cost('7','usd',{project_id:null})])]),
    page([bucket(1,[cost(1,'zzz',{project_id:null})])]),page([bucket(1,[{...grouped,object:'organization.usage.completions.result'}])]),
    page([bucket(1,[])],'cursor'),{...page([]),next_page:'leftover'},page([],'empty')
  ]) {
    const {result}=read([page([bucket(0,[cost(8)])]),page([bucket(0,[grouped])],'cursor'),bad])
    const report=await result
    assert.equal(report.breakdownError?.code,'invalid_response')
    assert.deepEqual(report.days[0]!.currencies[0],{currency:'USD',total:'8',groupedTotal:null,difference:null,status:'missing-breakdown',groups:[]})
  }
})

test('fails the entire baseline on malformed or duplicate totals, partial pages and HTTP errors',async () => {
  for(const [input,code] of [
    [page([bucket(0,[cost(1),cost(2)])]),'invalid_response'],[page([bucket(0,[cost(1,'usd',{line_item:'detail'})])]),'invalid_response'],
    [new Response(null,{status:403}),'unauthorized'],[new Response(null,{status:302,headers:{location:'https://elsewhere.test'}}),'upstream_error'],
    [new Response('{"data":[]}',{headers:{'content-type':'application/json','content-length':String(256*1024+1)}}),'response_too_large']
  ] as const) {
    const {result,calls}=read([input])
    await assert.rejects(result,{code})
    assert.equal(calls.length,1)
  }
  const {result,calls}=read([page([bucket(0,[cost(1)])],'next'),page([bucket(0,[cost(1)])])])
  await assert.rejects(result,{code:'invalid_response'})
  assert.equal(calls.length,2)
})

test('propagates permission and throttling errors from grouped pagination without retrying',async () => {
  const retry='Sat, 01 Dec 2029 08:00:00 GMT'
  for (const [status,code] of [[429,'rate_limited'],[403,'unauthorized']] as const) {
    const {result,calls}=read([page([bucket(0,[cost(1)])]),page([bucket(0,[cost(1,'usd',{project_id:null})])],'next'),
      new Response(null,{status,headers:{'retry-after':retry}})])
    const report=await result
    assert.deepEqual(report.breakdownError,{code,retryAt:status===429?Date.parse(retry):null})
    assert.equal(calls.length,3)
    assert.deepEqual(report.days[0]!.currencies[0]!.groups,[])
  }
})

test('bounds both reports to three pages each, the breakdown to 512 rows and each day to 16 currencies',async () => {
  const pages=(grouped:boolean,continued:boolean)=>[0,1,2].map(i=>page([bucket(i,[cost(0,'usd',grouped?{project_id:null}:{})])],i<2||continued?String(i):null))
  const failed=read(pages(false,true))
  await assert.rejects(failed.result,{code:'response_too_large'})
  assert.equal(failed.calls.length,3)
  const detail=read([...pages(false,false),...pages(true,true)])
  assert.equal((await detail.result).breakdownError?.code,'response_too_large')
  assert.equal(detail.calls.length,6)
  const rows=(n:number)=>Array.from({length:n},(_,i)=>cost(0,'usd',{project_id:String(i)}))
  const oversized=await read([page([]),page([bucket(0,rows(256))],'next'),page([bucket(1,rows(257))])]).result
  assert.equal(oversized.breakdownError?.code,'response_too_large')
  const currencies=Intl.supportedValuesOf('currency').slice(0,17).map(c=>cost(0,c.toLowerCase()))
  await assert.rejects(read([page([bucket(0,currencies)])]).result,{code:'response_too_large'})
})

test('times out the grouped report once while retaining its completed baseline',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  let requests=0
  let signalGrouped!:()=>void
  const started=new Promise<void>(resolve=>{ signalGrouped=resolve })
  const result=readOpenAiCostBreakdown(provider,credentials,range,'line_item',{now,fetcher:async ()=>{
    if(++requests===1)return Response.json(page([bucket(0,[cost(0)])]))
    signalGrouped()
    return new Promise<Response>(()=>{})
  }})
  await started
  t.mock.timers.tick(8_000)
  const report=await result
  assert.equal(report.breakdownError?.code,'timeout')
  assert.equal(report.days[0]!.currencies[0]!.total,'0')
  assert.equal(requests,2)
})

test('rejects partial HTTP success and honors caller cancellation before requesting any pages',async ()=>{
  for (const init of [{status:206},{headers:{'content-range':'bytes 0-9/32'}}]) {
    const {result}=read([Response.json(page([]),init)])
    await assert.rejects(result,{code:'invalid_response'})
  }
  const controller=new AbortController()
  let calls=0
  const result=readOpenAiCostBreakdown(provider,credentials,range,'project_id',{now,signal:controller.signal,
    fetcher:async (_input,init)=>{
      calls++
      if(calls===1)return Response.json(page([bucket(0,[cost(1)])]))
      return new Promise<Response>((_,reject)=>{
        init!.signal!.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true})
        controller.abort()
      })
    }})
  assert.deepEqual((await result).breakdownError,{code:'timeout',retryAt:null})
  await assert.rejects(readOpenAiCostBreakdown(provider,credentials,range,'project_id',{
    now,signal:controller.signal,fetcher:async()=>{calls++;return Response.json(page([]))}
  }),{code:'timeout'})
  assert.equal(calls,2)
})

test('rejects ambiguous duplicate cost values and dimension keys on the wire',async () => {
  const baseline=JSON.stringify(page([bucket(0,[cost(3)])]))
  const ambiguousAmount=baseline.replace('"value":3','"value":4,"value":3')
  const json={headers:{'content-type':'application/json'}}
  await assert.rejects(read([new Response(ambiguousAmount,json),page([])]).result,{code:'invalid_response'})

  const detail=JSON.stringify(page([bucket(0,[cost(3,'usd',{project_id:'good'})])]))
  const ambiguousName=detail.replace('"project_id":"good"','"project_id":null,"project_id":"good"')
  const report=await read([page([bucket(0,[cost(3)])]),new Response(ambiguousName,json)]).result
  assert.equal(report.breakdownError?.code,'invalid_response')
  assert.equal(report.days[0]!.currencies[0]!.total,'3')
  assert.deepEqual(report.days[0]!.currencies[0]!.groups,[])
})

test('accepts the Cookbook organization metadata and compares only explicit organization IDs within and across reports',async () => {
  const baseline=(id:unknown)=>cost(7,'usd',{organization_id:id,project_id:null,line_item:null})
  const grouped=(id:unknown)=>cost(7,'usd',{organization_id:id,project_id:'project'})
  const report=await read([page([bucket(0,[baseline('org-fixture')]),bucket(1,[baseline(null)])]),
    page([bucket(0,[grouped('org-fixture')]),bucket(1,[cost(7,'usd',{project_id:'project'})])])]).result
  assert.deepEqual(report.days.slice(0,2).map(d=>d.currencies[0]!.status),['matched','matched'])
  assert.equal(report.breakdownError,null)
  assert.ok(!JSON.stringify(report).includes('org-fixture'))

  for (const badId of ['org-other','',false,'a'.repeat(513),'first\nsecond']) {
    const failed=read([page([bucket(0,[baseline('org-fixture')])],'opaque'),page([bucket(1,[baseline(badId)])])])
    await assert.rejects(failed.result,{code:'invalid_response'})
    assert.equal(failed.calls.length,2)
  }
  for (const first of [baseline('org-fixture'),cost(7)]) {
    const mixed=await read([page([bucket(0,[first])]),
      page([bucket(0,[grouped('org-fixture')])],'opaque'),page([bucket(1,[grouped('org-other')])])]).result
    assert.equal(mixed.breakdownError?.code,'invalid_response')
    assert.equal(mixed.days[0]!.currencies[0]!.total,'7')
    assert.deepEqual(mixed.days[0]!.currencies[0]!.groups,[])
  }
  const mismatch=await read([page([bucket(0,[baseline('org-fixture')])]),page([bucket(0,[grouped('org-other')])])]).result
  assert.equal(mismatch.breakdownError?.code,'invalid_response')
  assert.equal(mismatch.days[0]!.currencies[0]!.status,'missing-breakdown')
})
