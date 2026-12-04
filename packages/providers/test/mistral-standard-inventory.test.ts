import assert from 'node:assert/strict'
import test from 'node:test'
import {object,parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {mistralStandardInventory} from '../mistral/standard-inventory.ts'

const [files,batches] = mistralStandardInventory
const asOf = '2026-12-03T00:00:00.000Z'
const file = (i:number) => ({id:'secret-file-'+i,bytes:2,filename:'private-name'})
const batch = (i:number) => ({id:'secret-job-'+i,status:'RUNNING',total_requests:30,completed_requests:10,
  succeeded_requests:8,failed_requests:2,outputs:[{text:'private-output'}],errors:[{message:'private-error'}]})
const list = (total:unknown,data:unknown) => ({object:'list',total,data})

async function read(adapter:(typeof mistralStandardInventory)[number],pages:readonly unknown[]) {
  const visited:number[] = []
  const http = {async get(page?:number|string) {
    assert.equal(page,visited.length)
    visited.push(visited.length)
    assert.ok(visited.length <= pages.length && visited.length <= 4)
    return parseLosslessJson(JSON.stringify(pages[visited.length-1]))
  }}
  const payload = await adapter.pagination.read(http,asOf)
  const metrics = adapter.decode(object(payload))
  assert.equal(visited.length,pages.length)
  return metrics
}

test('Mistral totals all four pages of visible files exactly and emits only the fixed resource',async()=>{
  const pages = Array.from({length:4},(_,page)=>list(400,Array.from({length:100},(_,i)=>file(page*100+i))))
  const rows = (pages[0]!.data as ReturnType<typeof file>[])
  Object.assign(rows[0]!,{bytes:JSON.rawJSON('9007199254740993')})
  const metrics = await read(files,pages)
  assert.deepEqual(metrics.map(([key,value])=>[key,value]),[
    ['standard_visible_files','400'],['standard_visible_file_bytes','9007199254741791']
  ])
  assert.ok(metrics.every(([, ,details])=>details?.coverage==='resource' && details.completeness==='unknown' &&
    details.resourceId==='standard/files'))
  assert.doesNotMatch(JSON.stringify(metrics),/secret-|private-/)
})

test('Mistral distinguishes unknown file sizes, known zero sizes, and empty inventories',async()=>{
  const unknown = await read(files,[list(2,[file(1),{...file(2),bytes:null}])])
  assert.deepEqual(unknown.map(([key,value])=>[key,value]),[['standard_visible_files','2']])
  assert.deepEqual(files.refreshMetrics,['standard_visible_files','standard_visible_file_bytes'])
  const zero = await read(files,[list(1,[{...file(1),bytes:0}])])
  assert.deepEqual(zero.map(([,value])=>value),['1','0'])
  assert.deepEqual((await read(files,[list(0,[])])).map(([,value])=>value),['0','0'])
})

test('Mistral sums independent job counters losslessly and groups only observed documented statuses',async()=>{
  const statuses = ['QUEUED','RUNNING','SUCCESS','FAILED','TIMEOUT_EXCEEDED','CANCELLATION_REQUESTED','CANCELLED']
  const jobs = statuses.map((status,i)=>({...batch(i),status}))
  Object.assign(jobs[0]!,{total_requests:JSON.rawJSON('9007199254740993')})
  const metrics = await read(batches,[list(8,[...jobs,batch(7)])])
  assert.deepEqual(Object.fromEntries(metrics.filter(([key])=>key!=='standard_batch_jobs_by_status')
    .map(([key,value])=>[key,value])),{
    standard_visible_batch_jobs:'8',standard_batch_total_requests:'9007199254741203',standard_batch_completed_requests:'80',
    standard_batch_succeeded_requests:'64',standard_batch_failed_requests:'16'
  })
  assert.deepEqual(Object.fromEntries(metrics.filter(([key])=>key==='standard_batch_jobs_by_status')
    .map(([,value,details])=>[details!.resourceId,value])),
    Object.fromEntries(statuses.map(status=>['standard/batches/status/'+status.toLowerCase(),status==='RUNNING'?'2':'1'])))
  assert.ok(metrics.every(([, ,details])=>details?.coverage==='resource' && details.completeness==='unknown'))
  assert.doesNotMatch(JSON.stringify(metrics),/private-|secret-/)
  const empty = await read(batches,[list(0,[])])
  assert.equal(empty.length,5)
  assert.ok(empty.every(([,value,details])=>value==='0' && details?.resourceId==='standard/batches'))
  assert.deepEqual(new Set(batches.refreshMetrics),new Set(metrics.map(([key])=>key)))
})

test('Mistral publishes the provider total alone when details exceed the four-page budget',async()=>{
  for (const [adapter,factory,key] of [[files,file,'standard_visible_files'],[batches,batch,'standard_visible_batch_jobs']] as const) {
    const rows = Array.from({length:100},(_,i)=>factory(i))
    const metrics = await read(adapter,[list(JSON.rawJSON('9007199254740993'),rows)])
    assert.deepEqual(metrics.map(([key,value])=>[key,value]),[[key,'9007199254740993']])
    await assert.rejects(read(adapter,[list(401,[...rows.slice(1),rows[99]])]),{code:'invalid_response'})
    await assert.rejects(read(adapter,[list(401,rows.slice(1))]),{code:'invalid_response'})
  }
})

test('Mistral rejects missing totals, mismatched totals or page sizes, malformed rows and repeated IDs',async()=>{
  const first = Array.from({length:100},(_,i)=>file(i))
  const cases = [
    [{data:[]}],[list(null,[])],[list('0',[])],[list(-1,[])],[list(0.5,[])],[list(0,{})],[list(1,[])],
    [list(1,[null])],[list(1,[{id:'   ',bytes:0}])],[list(1,[{id:'missing-bytes'}])],
    [list(1,[{...file(0),bytes:-1}])],[list(1,[{...file(0),bytes:'2'}])],
    [list(2,[file(0),file(0)])],[list(101,first.slice(1))],[list(99,first)],
    [list(101,first),list(100,[file(100)])],[list(101,first),list(101,[])],
    [list(101,first),list(101,[file(0)])],[list(200,first),list(200,first)]
  ]
  for (const pages of cases) await assert.rejects(read(files,pages),{code:'invalid_response'})
  for (const malformed of [{status:null},{status:'private-status'},{total_requests:-1},{completed_requests:null},
    {succeeded_requests:1.2},{failed_requests:'2'}]) {
    await assert.rejects(read(batches,[list(2,[batch(0),{...batch(1),...malformed}])]),{code:'invalid_response'})
  }
})
