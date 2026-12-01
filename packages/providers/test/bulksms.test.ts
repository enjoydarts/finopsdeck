import assert from 'node:assert/strict'
import {test} from 'node:test'
import {findProvider} from '../src/catalog.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'
import {collectBulkSmsPage} from '../bulksms/adapter.ts'
import {bulkSmsRecentDayStart} from '../bulksms/definition.ts'
import {ProviderError} from '../../plugin-sdk/src/index.ts'

const at='2026-12-01T14:15:00.000Z',day='2026-11-30',start=day+'T00:00:00.000Z',end='2026-12-01T00:00:00.000Z'
const manifest=findProvider('bulksms')!,creds={keyId:'fixture-id',apiKey:'fixture-secret'}
const profile={credits:{balance:6.75,limit:40},quota:{size:200,remaining:0},company:{name:'discard-this-company'},
  username:'discard-this-user',commerce:{bankPaymentReference:'discard-this-bank-reference'}}
const record=(id:string,type='SENT',creditCost:number|null=.75,numberOfParts:number|null=2,date=start)=>({
  id,type,creditCost,numberOfParts,submission:{date,id:'discard-this-submission'},body:'discard-this-body',to:'invalid-recipient',from:'invalid-sender'})
function mock(pages:unknown[],account:unknown=profile,expectedDay=day){
  const cursors:(string|undefined)[]=[],paths:string[]=[]
  const fetcher:typeof fetch=async(input,init)=>{
    const u=new URL(String(input));paths.push(u.pathname)
    assert.equal(u.origin,'https://api.bulksms.com');assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Basic '+btoa('fixture-id:fixture-secret'))
    let value:unknown=account
    if(u.pathname==='/v1/profile')assert.equal(u.search,'')
    else {
      assert.equal(u.pathname,'/v1/messages')
      assert.deepEqual([...u.searchParams.keys()],['filter','sortOrder','limit'])
      assert.equal(u.searchParams.get('sortOrder'),'DESCENDING');assert.equal(u.searchParams.get('limit'),'100')
      const [lower,upper,cursor,...extra]=u.searchParams.get('filter')!.split('&')
      assert.equal(lower,'submission.date>='+expectedDay+'T00:00:00Z')
      assert.equal(upper,'submission.date<'+new Date(Date.parse(expectedDay+'T00:00:00Z')+86400000).toISOString().replace('.000Z','Z'))
      assert.deepEqual(extra,[]);if(cursor)assert.match(cursor,/^id<[1-9]\d*$/)
      value=pages[cursors.length];cursors.push(cursor?.slice(3))
    }
    assert.notEqual(value,undefined)
    return value instanceof Response?value:Response.json(value)
  }
  return {fetcher,cursors,paths}
}
test('BulkSMS uses an empty continuation after short pages, records native credits, parts and counts, discards identifying fields',async()=>{
  const f=mock([[record('9007199254740994'),record('9007199254740993','RECEIVED',0,1)], [record('17','SENT',.1,3,'2026-12-01T00:59:59+01:00')],[]])
  const receipt='2026-12-02T00:00:00.012Z'
  const page=await collectBulkSmsPage(manifest,creds,at,f.fetcher,undefined,()=>receipt)
  assert.deepEqual(f.cursors,[undefined,'9007199254740993','17'])
  assert.deepEqual(Object.fromEntries(page.observations.map(p=>[p.metricId.slice('bulksms.'.length),p.value])),{
    account_credits:'6.75',credit_limit:'40',daily_message_limit:'200',daily_messages_remaining:'0',
    daily_sent_messages:'2',daily_received_messages:'1',daily_sent_parts:'5',daily_received_parts:'1',daily_sent_credits:'0.85',daily_received_credits:'0'})
  assert.ok(page.observations.every(p=>p.observedAt===receipt&&p.resourceId==='account'&&p.currency===undefined))
  assert.ok(page.observations.filter(p=>p.kind==='period_total').every(p=>p.periodStart===start&&p.periodEnd===end&&p.reportedDate===day))
  assert.doesNotMatch(JSON.stringify(page),/discard-this|invalid-recipient|invalid-sender|900719925474099/)
  assert.deepEqual(await mapCostRecords('bulksms','fixture',page.observations),[])
  assert.deepEqual(page.sources?.map(s=>s.status),['available','available','available','available'])
})
test('BulkSMS missing directional credit or parts leaves the corresponding family unknown, and a complete empty list proves visible zero',async()=>{
  const f=mock([[record('10','SENT',null,2),record('9','RECEIVED',0,null)],[]])
  const result=await collectBulkSmsPage(manifest,creds,at,f.fetcher,day)
  assert.ok(!f.paths.includes('/v1/profile'));assert.equal(result.refreshMetricIds,undefined)
  assert.deepEqual(result.observations.map(p=>p.metricId.split('.')[1]),['daily_sent_messages','daily_received_messages','daily_sent_parts','daily_received_credits'])
  const empty=await collectBulkSmsPage(manifest,creds,at,mock([[]]).fetcher,day)
  assert.equal(empty.observations.length,6);assert.ok(empty.observations.every(p=>p.value==='0'))
})
test('BulkSMS rejects incomplete pagination, inconsistent dates and malformed rows while preserving the independent profile',async()=>{
  const rows=[record('20'),record('15')]
  for(const pages of [
    [rows,[record('16')]],[[record('1'),record('1')]],[[record('1','UNKNOWN')]],[[record('01')]],
    [[record('1','SENT',1,1,end)]],[[record('1','SENT',1,1,'2026-11-29T23:59:59Z')]],
    [Array.from({length:101},(_,i)=>record(String(200-i)))],[{}],
    Array.from({length:5},(_,i)=>[record(String(100-i))])
  ]){
    const f=mock(pages)
    const result=await collectBulkSmsPage(manifest,creds,at,f.fetcher)
    assert.ok(result.error);assert.ok(f.cursors.length<=5)
    assert.deepEqual(result.observations.map(p=>p.metricId),['bulksms.account_credits','bulksms.credit_limit','bulksms.daily_message_limit','bulksms.daily_messages_remaining'])
    assert.deepEqual(result.sources?.map(s=>s.status),['available','unavailable','unavailable','unavailable'])
    assert.equal(result.refreshMetricIds?.length,4)
  }
})
test('BulkSMS accepts 400 records plus proof, preserves missing credit limit, and keeps numeric precision',async()=>{
  const pages=Array.from({length:4},(_,i)=>Array.from({length:100},(_,j)=>record(String(400-i*100-j),'SENT',.1,1)))
  const f=mock([...pages,[]],new Response('{"credits":{"balance":0.123456789012345678},"quota":{"size":0,"remaining":0}}',{headers:{'content-type':'application/json'}}))
  const result=await collectBulkSmsPage(manifest,creds,at,f.fetcher)
  const value=(id:string)=>result.observations.find(p=>p.metricId==='bulksms.'+id)?.value
  assert.equal(value('account_credits'),'0.123456789012345678');assert.equal(value('credit_limit'),undefined)
  assert.equal(value('daily_sent_messages'),'400');assert.equal(value('daily_sent_credits'),'40');assert.equal(f.paths.length,6)
})
test('BulkSMS body/status failures remain unknown and 429 survives a successful profile or failed historic request',async()=>{
  for(const bad of [{...profile,credits:{balance:'5'}},{...profile,quota:{size:1,remaining:-1}},{...profile,quota:{size:2**31,remaining:0}}]){
    const page=await collectBulkSmsPage(manifest,creds,at,mock([[]],bad).fetcher)
    assert.equal(page.error,'invalid_response');assert.equal(page.observations.length,6)
    assert.ok(!page.refreshMetricIds?.includes('bulksms.account_credits'))
  }
  const limited=()=>new Response(null,{status:429,headers:{'Retry-After':'61'}})
  const result=await collectBulkSmsPage(manifest,creds,at,mock([[record('51')],limited()]).fetcher)
  assert.equal(result.error,'rate_limited');assert.ok(result.retryAt!>=Date.now()+59000);assert.equal(result.observations.length,4)
  for(const [response,expected] of [[limited(),'rate_limited'],[new Response(null,{status:403}),'unauthorized']] as const){
    await assert.rejects(collectBulkSmsPage(manifest,creds,at,mock([response]).fetcher,day),
      (e:unknown)=>e instanceof ProviderError&&e.code===expected&&e.sources!.every(s=>s.status==='unavailable'))
  }
})
test('BulkSMS distinguishes its documented default from explicit historical retrieval and rejects open dates',async()=>{
  assert.equal(bulkSmsRecentDayStart(Date.parse(at)),'2026-11-25')
  assert.equal(bulkSmsRecentDayStart(Date.parse('2026-12-01T00:00:00Z')),'2026-11-24')
  const f=mock([[]],profile,'2026-11-25')
  assert.equal((await collectBulkSmsPage(manifest,creds,at,f.fetcher,'2026-11-25')).observations.length,6)
  const older='2026-10-21',olderStart=older+'T00:00:00.000Z'
  const empty=await collectBulkSmsPage(manifest,creds,at,mock([[]],profile,older).fetcher,older)
  assert.deepEqual(empty.observations,[]);assert.ok(empty.sources?.every(s=>s.status==='no_data'))
  const rows=await collectBulkSmsPage(manifest,creds,at,mock([[record('9','RECEIVED',0,0,olderStart)],[]],profile,older).fetcher,older)
  assert.deepEqual(rows.observations.map(r=>[r.metricId,r.value,r.completeness]),[
    ['bulksms.daily_received_messages','1','unknown'],['bulksms.daily_received_parts','0','unknown'],['bulksms.daily_received_credits','0','unknown']])
  for(const d of ['2026-12-01','2026-11-31','not-a-date']){
    await assert.rejects(collectBulkSmsPage(manifest,creds,at,async()=>assert.fail('no request'),d),{code:'invalid_timestamp'})
  }
})

test('BulkSMS rejects a 200 profile contaminated by an upstream error envelope at any numeric source',async()=>{
  const problem={type:'https://developer.bulksms.com/json/v1/errors/#unavailable',title:'Unavailable',status:503,detail:'discard-this-detail'}
  for(const invalid of [{...profile,...problem},{...profile,credits:{...profile.credits,errors:[{}]}},
    {...profile,quota:{...profile.quota,...problem}},{...profile,success:false}]){
    const page=await collectBulkSmsPage(manifest,creds,at,mock([[]],invalid).fetcher)
    assert.equal(page.error,'invalid_response');assert.equal(page.sources?.[0]?.status,'unavailable')
    assert.ok(!page.observations.some(p=>p.metricId==='bulksms.account_credits'))
    assert.ok(!page.refreshMetricIds?.includes('bulksms.daily_message_limit'))
    assert.doesNotMatch(JSON.stringify(page),/discard-this-detail/)
  }
})

test('BulkSMS malformed optional quantities suppress only the affected direction and quantity',async()=>{
  for(const [field,value,family,metric] of [['creditCost','not-numeric','credits','credits'],['numberOfParts',1.25,'parts','parts']] as const){
    const row={...record('14'),[field]:value},f=mock([[row,record('13','RECEIVED',.25,1)],[]])
    const page=await collectBulkSmsPage(manifest,creds,at,f.fetcher,day)
    assert.equal(page.error,'invalid_response')
    assert.equal(page.sources?.find(s=>s.id==='bulksms-message-'+family)?.status,'unavailable')
    const values=Object.fromEntries(page.observations.map(p=>[p.metricId,p.value]))
    assert.equal(values['bulksms.daily_sent_'+metric],undefined)
    assert.equal(values['bulksms.daily_received_'+metric],field==='creditCost'?'0.25':'1')
    assert.equal(values['bulksms.daily_sent_'+(field==='creditCost'?'parts':'credits')],field==='creditCost'?'2':'0.75')
    assert.equal(values['bulksms.daily_sent_messages'],'1');assert.equal(values['bulksms.daily_received_messages'],'1')
  }
})
