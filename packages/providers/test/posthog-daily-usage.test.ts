import assert from 'node:assert/strict'
import test from 'node:test'
import {JsonNumber, ProviderError} from '../../plugin-sdk/src/index.ts'
import {readPosthogDailyUsage} from '../posthog/daily-usage.ts'

const periodStart = '2026-12-02T00:00:00.000Z'
const periodEnd = '2026-12-03T00:00:00.000Z'
const reportedDate = '2026-12-02'
const window = {periodStart,periodEnd,reportedDate}
const events = 'event_count_in_period'
const recordings = 'recording_count_in_period'
const desktopTokens = 'posthog_code_token_credits_used_in_period'
const row = {id:1,label:'Events',breakdown_type:'type',breakdown_value:events,
  data:[new JsonNumber('9007199254740993')],dates:[reportedDate]}
const project = (type: string, id: unknown) => ({...row,breakdown_type:'multiple',breakdown_value:[type,id]})
const read = (rows: readonly unknown[], projects = false) => readPosthogDailyUsage(rows,periodStart,periodEnd,projects)
const invalid = (cause: unknown) => cause instanceof ProviderError && cause.code === 'invalid_response'

test('attributes exact organization samples to the product named by the typed meter', () => {
  assert.deepEqual(read([row,{...row,breakdown_value:[recordings],data:['0']}]),[
    ['daily_usage_event_count_in_period','9007199254740993',{...window,resourceId:'product/product_analytics',unit:'count'}],
    ['daily_usage_recording_count_in_period','0',{...window,resourceId:'product/session_replay',unit:'count'}]
  ])
})

test('preserves independent meters per project and exact numeric project identities', () => {
  const first = {...window,resourceId:'project/9007199254740993',unit:'count'}
  assert.deepEqual(read([project(events,new JsonNumber('9007199254740993')),project(recordings,'9007199254740993'),
    project(events,'42')],true),[
    ['daily_usage_event_count_in_period','9007199254740993',first],
    ['daily_usage_recording_count_in_period','9007199254740993',first],
    ['daily_usage_event_count_in_period','9007199254740993',{...window,resourceId:'project/42',unit:'count'}]
  ])
})

test('normalizes reported fractional cents to exact USD usage and keeps diagnostic resource identity', () => {
  for (const [cents,usd] of [
    ['9007199254740993123.004','90071992547409931.23004'],['3.1e-8','0.00000000031'],['0','0'],['1000','10']
  ] as const) {
    assert.deepEqual(read([{...row,breakdown_value:desktopTokens,data:[new JsonNumber(cents)]}]),[
      ['daily_usage_posthog_code_token_credits_used_in_period',usd,{...window,resourceId:'usage/' + desktopTokens,unit:'money',currency:'USD'}]
    ])
  }
})

test('preserves fractional ingestion quantities with their native units', () => {
  assert.deepEqual(read([{...row,breakdown_value:'logs_and_traces_mb_in_period',data:[new JsonNumber('9.007199254740993001e4')]}]),[
    ['daily_usage_logs_and_traces_mb_in_period','90071.99254740993001',{...window,resourceId:'product/logs',unit:'megabytes'}]
  ])
})

test('omits absent samples and unknown meters without fabricating readings', () => {
  assert.deepEqual(read([{...row,data:[],dates:[]},{...row,breakdown_value:'future_meter',data:['2.75']}]),[])
})

test('treats omitted optional arrays as empty while requiring matched dates and values', () => {
  const absent = {id:row.id,label:row.label,breakdown_type:'type',breakdown_value:events}
  for (const empty of [absent,{...absent,dates:[]},{...absent,data:[]}]) assert.deepEqual(read([empty]),[])
  for (const incomplete of [{...absent,dates:[reportedDate]},{...absent,data:['0']},{...absent,dates:null},{...absent,data:null}]) {
    assert.throws(() => read([incomplete]),invalid)
  }
  assert.throws(() => read([absent,row]),invalid)
})

test('rejects malformed or aggregate breakdowns even if the label suggests a recognized product', () => {
  for (const value of [null,{},[],[events,recordings],[[events]],['other'],42,'', 'other','__other__','../events',' events','events\n']) {
    assert.throws(() => read([{...row,breakdown_value:value}]),invalid)
  }
  assert.throws(() => read([{...row,breakdown_type:'multiple'}]),invalid)
  assert.throws(() => read([row],true),invalid)
  for (const value of [null,events,[events],[events,'5','extra'],['__other__','5'],['other','5'],
    [events,'other'],[events,'__other__'],['5',events],[events,'03'],[events,'0'],[events,'2.0'],[events,3],
    [events,new JsonNumber('3.0')],[events,new JsonNumber('3e0')]]) {
    assert.throws(() => read([{...row,breakdown_type:'multiple',breakdown_value:value}],true),invalid)
  }
})

test('rejects duplicate typed identities across pages including unknown and absent samples', () => {
  const unknown = {...row,breakdown_value:'future_meter',data:[],dates:[]}
  assert.throws(() => read([row,{...row,id:25}]),invalid)
  assert.throws(() => read([row,{...row,breakdown_value:[events]}]),invalid)
  assert.throws(() => read([unknown,unknown]),invalid)
  assert.throws(() => read([project(events,'9'),project(events,new JsonNumber('9'))],true),invalid)
})

test('validates the date, length and exact nonnegative data even for unknown meters', () => {
  for (const meter of [events,'future_meter']) {
    for (const series of [
      {data:null},{dates:null},{dates:[]},{data:[]},{dates:['2026-12-01']},{dates:[periodStart]},
      {dates:[reportedDate,reportedDate],data:['1','2']},{data:[null]},{data:['-0.1']},{data:['nan']},{data:[1]}
    ]) assert.throws(() => read([{...row,breakdown_value:meter,...series}]),invalid)
  }
  for (const meter of [events,'rows_synced_in_period','billable_feature_flag_requests_count_in_period','workflow_emails_sent_in_period']) {
    assert.throws(() => read([{...row,breakdown_value:meter,data:['0.1']}]),invalid)
  }
  assert.throws(() => read([{...row,breakdown_value:desktopTokens,data:['-1']}]),invalid)
})
