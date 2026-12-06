import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {test} from 'node:test';
import {createToken,decryptCredentials} from '../../../packages/core/src/security.ts';
import {
  confirmGcpBillingImport,createGcpBillingPreview,gcpBillingPreviewFormLimit,listGcpBillingImports,
  loadGcpBillingImport,loadGcpBillingSource,undoGcpBillingImport,gcpFocusArchive
} from '../src/lib/server/gcp-billing-imports.ts';
import { loadGcpBillingMonthComparison } from '../src/lib/server/gcp-billing-month-comparison.ts';

const now = '2026-12-02T12:00:00.000Z';
const origin = 'https://admin.example';
const account = '012345-ABCDEF-012345';
const tick = (n:number) => '2026-12-02T08:00:00.' + String(n).padStart(6,'0') + 'Z';

function snapshot(n:number,groups:string[][] = [['Compute']],invoiceMonth = '202611') {
  const parts = groups.map((services,i) => ({
    name:'part' + i + '.jsonl',
    text:'\uFEFF' + services.map(description => JSON.stringify({
      billing_account_id:account,invoice:{month:invoiceMonth},service:{id:'6F81-5844-456A',description},
      sku:{id:'ABCD-1234-5678',description:'Meter'},project:{id:'project-1'},
      usage_start_time:'2026-10-31T12:00:00Z',usage_end_time:'2026-10-31T13:00:00Z',export_time:'2026-12-01T00:00:00Z',
      cost_type:'regular',currency:'USD',cost:'0.100000001',credits:[{amount:'-0.01',type:'PROMOTION'}]
    })).join('\r\n') + '\r\n'
  }));
  return {parts,accountId:account,invoiceMonth,capturedAt:tick(n),expectedRows:groups.flat().length};
}

function fixture(observeRead?:(result:unknown)=>void) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0068_gcp_billing_imports.sql',import.meta.url),'utf8'));
  function prepare(query:string,args:SQLInputValue[] = []) {
    const statement = sql.prepare(query);
    return {
      bind:(...values:SQLInputValue[]) => prepare(query,values),
      all:async () => {
        const results = statement.all(...args);
        observeRead?.(results);
        return {results};
      },
      first:async () => {
        const result = statement.get(...args) ?? null;
        observeRead?.(result);
        return result;
      },
      run:async () => ({meta:statement.run(...args)})
    };
  }
  const db = {prepare} as unknown as D1Database;
  const key = createToken();
  const tryPreview = (source:ReturnType<typeof snapshot>) => createGcpBillingPreview(db,key,origin,source,now);
  const confirm = (token:string,when=now) => confirmGcpBillingImport(db,key,origin,token,when);
  async function preview(source:ReturnType<typeof snapshot>) {
    const result = await tryPreview(source);
    if (result.state !== 'ready') assert.fail(JSON.stringify(result));
    return result.preview;
  }
  async function save(source:ReturnType<typeof snapshot>) {
    const draft = await preview(source);
    const result = await confirm(draft.token);
    if (result.state !== 'saved') assert.fail(JSON.stringify(result));
    return result.id;
  }
  function migrateFocus() {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/0084_gcp_focus_imports.sql',import.meta.url),'utf8'));
  }
  return {db,key,sql,tryPreview,confirm,preview,save,migrateFocus,[Symbol.dispose]:() => sql.close()};
}

function focusSnapshot(n:number,service = 'Compute') {
  const row = {BillingAccountId:account,BillingAccountType:null,BillingCurrency:'USD',
    BillingPeriodStart:'2026-11-01T00:00:00Z',BillingPeriodEnd:'2026-12-01T00:00:00Z',
    ChargePeriodStart:'2026-11-03T00:00:00Z',ChargePeriodEnd:'2026-11-03T01:00:00Z',ChargeCategory:'Usage',
    ChargeClass:null,ServiceName:service,BilledCost:'1.000000001',EffectiveCost:'0',ContractedCost:null,ListCost:'3.5',
    x_ExportTime:'2026-12-01T00:00:00Z',Tags:[{key:'tag',value:'=元の値'}]};
  return {parts:[{name:'focus.ndjson',text:'\uFEFF'+JSON.stringify(row)+'\r\n'}],
    accountId:account,invoiceMonth:'202611',capturedAt:tick(n),expectedRows:1};
}

async function focusDraft(f:ReturnType<typeof fixture>,source:ReturnType<typeof focusSnapshot>) {
  const draft = await gcpFocusArchive.preview(f.db,f.key,origin,source,now);
  if (draft.state !== 'ready') assert.fail(JSON.stringify(draft));
  return draft.preview;
}

test('adding FOCUS preserves existing Standard rows, outstanding drafts and independent files and undo',async () => {
  using f = fixture();
  const standard = snapshot(1);
  const prior = await f.save(standard);
  const pending = await f.preview(snapshot(2));
  f.migrateFocus();
  assert.deepEqual((await gcpFocusArchive.list(f.db)).items,[]);
  const source = focusSnapshot(1);
  const draft = await focusDraft(f,source);
  assert.equal(draft.previous,null);
  const standardContext = 'gcp-billing:standard:replacement:v1:' + origin;
  assert.deepEqual(JSON.parse((await decryptCredentials(f.key,standardContext,pending.token)).source!),snapshot(2));
  await assert.rejects(decryptCredentials(f.key,standardContext,draft.token));
  const confirm = (token:string) => gcpFocusArchive.confirm(f.db,f.key,origin,token,now);
  assert.deepEqual(await confirm(pending.token),{state:'expired'});
  assert.deepEqual(await f.confirm(draft.token),{state:'expired'});
  const [saved,replayed] = await Promise.all([confirm(draft.token),confirm(draft.token)]);
  if (saved.state !== 'saved') assert.fail(JSON.stringify(saved));
  assert.deepEqual(replayed,saved);
  const id = saved.id;
  assert.deepEqual((await gcpFocusArchive.list(f.db)).items.map(item=>item.id),[id]);
  assert.deepEqual(await gcpFocusArchive.loadSource(f.db,id,'focus.ndjson'),{source:source.parts[0]!.text});
  assert.deepEqual((await gcpFocusArchive.load(f.db,id))?.totals,
    [{currency:'USD',billed:'1.000000001',effective:'0',contracted:null,list:'3.5'}]);
  assert.equal(await gcpFocusArchive.load(f.db,prior),null);
  assert.equal(await loadGcpBillingImport(f.db,id),null);
  assert.equal(await gcpFocusArchive.undo(f.db,prior,now),false);
  assert.equal(await undoGcpBillingImport(f.db,id,now),false);
  assert.equal(await gcpFocusArchive.undo(f.db,id,now),true);
  assert.equal(await gcpFocusArchive.loadSource(f.db,id,'focus.ndjson'),null);
  assert.deepEqual(await loadGcpBillingSource(f.db,prior,'part0.jsonl'),{source:standard.parts[0]!.text});
  assert.equal((await f.confirm(pending.token)).state,'saved');
  assert.deepEqual(await confirm(draft.token),{state:'undone'});
});

test('FOCUS serializes competing captures, rejects stale drafts after undo and retains immutable capture identity',async () => {
  using f = fixture();
  f.migrateFocus();
  const confirm = (token:string) => gcpFocusArchive.confirm(f.db,f.key,origin,token,now);
  const initial = focusSnapshot(1);
  const earlier = await confirm((await focusDraft(f,initial)).token);
  if (earlier.state !== 'saved') assert.fail(JSON.stringify(earlier));
  const sources = [focusSnapshot(2,'Service A'),focusSnapshot(2,'Service B')];
  const drafts = await Promise.all(sources.map(source=>focusDraft(f,source)));
  const results = await Promise.all(drafts.map(draft=>confirm(draft.token)));
  assert.deepEqual(results.map(result=>result.state).sort(),['conflict','saved']);
  const i = results.findIndex(result=>result.state === 'saved');
  const winner = results[i]!;
  if (winner.state !== 'saved') assert.fail();
  const retry = (source:ReturnType<typeof focusSnapshot>) => gcpFocusArchive.preview(f.db,f.key,origin,source,now);
  assert.deepEqual(await retry(sources[i]!),{state:'unchanged'});
  const future = await focusDraft(f,focusSnapshot(3));
  assert.equal(future.previous?.id,winner.id);
  assert.equal(await gcpFocusArchive.undo(f.db,winner.id,now),true);
  assert.deepEqual(await confirm(future.token),{state:'conflict'});
  assert.deepEqual(await retry(sources[1-i]!),{state:'older'});
  assert.equal((await gcpFocusArchive.load(f.db,earlier.id))?.batch.active,true);
  assert.deepEqual(await gcpFocusArchive.loadSource(f.db,earlier.id,'focus.ndjson'),{source:initial.parts[0]!.text});
  assert.equal((await confirm((await focusDraft(f,sources[i]!)).token)).state,'saved');
});

test('a FOCUS confirmation rechecks the capture identity if database restore reuses a revision',async () => {
  using before = fixture();
  using restored = fixture();
  // Both databases have one insert and one undo. Only the restored database has seen capture 2.
  for (const [f,n] of [[before,1],[restored,2]] as const) {
    f.migrateFocus();
    const draft = await focusDraft(f,focusSnapshot(n,'Original'));
    const result = await gcpFocusArchive.confirm(f.db,f.key,origin,draft.token,now);
    if (result.state !== 'saved') assert.fail(JSON.stringify(result));
    await gcpFocusArchive.undo(f.db,result.id,now);
  }
  const pending = await focusDraft(before,focusSnapshot(2,'Different contents'));
  assert.deepEqual(await gcpFocusArchive.confirm(restored.db,before.key,origin,pending.token,now),{state:'conflict'});
  assert.deepEqual((await gcpFocusArchive.list(restored.db)).items.map(item=>item.active),[false]);
});

test('concurrent retries save one snapshot with exact files, paged detail, and decimal totals',async () => {
  using f = fixture();
  const input = snapshot(1,[Array(50).fill('Compute'),['Cloud Storage']]);
  const original = structuredClone(input);
  const pending = f.preview(input);
  Object.assign(input,snapshot(2,[['Different']]));
  const draft = await pending;
  assert.equal(draft.previous,null);
  assert.equal(draft.rowCount,51);
  assert.equal(draft.rows.length,50);
  assert.deepEqual((await listGcpBillingImports(f.db)).items,[]);
  const [result,retry] = await Promise.all([f.confirm(draft.token),f.confirm(draft.token)]);
  if (result.state !== 'saved') assert.fail(JSON.stringify(result));
  assert.deepEqual(retry,result);
  const {id} = result;
  assert.deepEqual((await listGcpBillingImports(f.db)).items.map(batch=>batch.id),[id]);
  for (const {name,text} of original.parts) assert.deepEqual(await loadGcpBillingSource(f.db,id,name),{source:text});
  assert.equal(await loadGcpBillingSource(f.db,id,'../part0.jsonl'),null);
  assert.equal(await loadGcpBillingSource(f.db,'unknown','part0.jsonl'),null);
  const detail = await loadGcpBillingImport(f.db,id,5);
  assert.equal(detail?.page,2);
  assert.equal(detail?.totalPages,2);
  assert.equal(detail?.rows.length,1);
  assert.equal(detail?.batch.capturedAt,tick(1));
  assert.deepEqual(detail?.totals,[{currency:'USD',gross:'5.100000051',credits:'-0.51',net:'4.590000051'}]);
  assert.equal(detail?.batch.active,true);
});

test('new captures advance the watermark even for identical rows, and both account and month isolate versions',async () => {
  using f = fixture();
  const id = await f.save(snapshot(1,[['A','B']]));
  const equivalent = snapshot(1,[['B'],['A']]);
  assert.deepEqual(await f.tryPreview(equivalent),{state:'unchanged'});
  assert.deepEqual(await f.tryPreview(snapshot(1,[['Changed']])),{state:'older'});
  const delayed = await f.preview(snapshot(3,[['Delayed']]));
  const latest = await f.save(snapshot(4,[['A','B']]));
  assert.deepEqual(await f.confirm(delayed.token),{state:'conflict'});
  assert.deepEqual(await f.tryPreview(snapshot(2)),{state:'older'});
  const month = await f.save(snapshot(1,[['Independent']],'202610'));
  const other = snapshot(1);
  other.accountId = '123456-ABCDEF-123456';
  for (const part of other.parts) part.text = part.text.replace(account,other.accountId);
  const anotherAccount = await f.save(other);
  assert.deepEqual((await listGcpBillingImports(f.db)).items.filter(batch=>batch.active).map(batch=>batch.id).sort(),
    [latest,month,anotherAccount].sort());
  assert.equal((await loadGcpBillingImport(f.db,id))?.batch.active,false);
});

test('competing drafts serialize and undo erases source, restores the previous version and invalidates stale confirmations',async () => {
  using f = fixture();
  const prior = await f.save(snapshot(1));
  const sources = [snapshot(2,[['First candidate']]),snapshot(3,[['Second candidate']])];
  const drafts = await Promise.all(sources.map(f.preview));
  const outcomes = await Promise.all(drafts.map(draft=>f.confirm(draft.token)));
  assert.deepEqual(outcomes.map(result=>result.state).sort(),['conflict','saved']);
  const index = outcomes.findIndex(result=>result.state === 'saved');
  const winner = outcomes[index]!;
  if (winner.state !== 'saved') assert.fail();
  const stale = await f.preview(snapshot(4));
  assert.equal(stale.previous?.id,winner.id);
  assert.equal(await undoGcpBillingImport(f.db,winner.id,now),true);
  assert.deepEqual(await f.confirm(drafts[index]!.token),{state:'undone'});
  assert.deepEqual(await f.confirm(stale.token),{state:'conflict'});
  assert.equal(await loadGcpBillingSource(f.db,winner.id,'part0.jsonl'),null);
  assert.deepEqual((await loadGcpBillingImport(f.db,winner.id))?.rows,[]);
  assert.equal((await loadGcpBillingImport(f.db,prior))?.batch.active,true);
  assert.deepEqual(await f.tryPreview({...snapshot(4,[['Different']]),capturedAt:sources[index]!.capturedAt}),{state:'older'});
  assert.notEqual(await f.save(sources[index]!),winner.id);
});

test('draft origin, expiry, capture time, and form bounds are enforced',async () => {
  using f = fixture();
  const source = snapshot(1);
  const {token} = await f.preview(source);
  assert.deepEqual(await confirmGcpBillingImport(f.db,f.key,'https://other.example',token,now),{state:'expired'});
  assert.deepEqual(await f.confirm(token,'2026-12-02T12:15:00.000Z'),{state:'expired'});
  assert.deepEqual(await f.confirm(token,'2026-12-02T08:00:00.000Z'),{state:'expired'});
  assert.deepEqual(await f.confirm('a'.repeat(gcpBillingPreviewFormLimit+1)),{state:'expired'});
  const future = await f.tryPreview({...source,capturedAt:'2026-12-02T12:00:00.000001Z'});
  assert.equal(future.state,'invalid');
  assert.deepEqual((await listGcpBillingImports(f.db)).items,[]);
});

test('a full page has no fractional or empty next page',async () => {
  using f = fixture();
  const id = await f.save(snapshot(1,[Array(50).fill('Compute')]));
  const detail = await loadGcpBillingImport(f.db,id,2);
  assert.deepEqual([detail?.totalPages,detail?.page,detail?.rows.length],[1,1,50]);
});

test('history cursor keeps all batches with identical creation timestamps',async () => {
  using f = fixture();
  const ids = [];
  for (let i=1;i<=21;i++) ids.push(await f.save(snapshot(i)));
  const first = await listGcpBillingImports(f.db);
  assert.equal(first.items.length,20);
  assert.ok(first.next);
  const second = await listGcpBillingImports(f.db,first.next);
  assert.equal(second.before,first.next);
  assert.equal(second.next,null);
  assert.deepEqual([...first.items,...second.items].map(batch=>batch.id),ids.toSorted().reverse());
});

test('the final detail page reads its own row from SQLite without transferring the large preceding rows',async () => {
  let readBytes = 0;
  using f = fixture(result => { readBytes += Buffer.byteLength(JSON.stringify(result)); });
  const id = await f.save(snapshot(1,[Array(100).fill('a'.repeat(1000)),['last row']]));
  readBytes = 0;
  const last = await loadGcpBillingImport(f.db,id,3);
  assert.deepEqual(last?.rows.map(item=>[item.service,item.file,item.row]),[['last row','part1.jsonl',1]]);
  assert.equal(last?.totalPages,3);
  assert.ok(readBytes < 8192,`Single detail row read ${readBytes} bytes`);
  await undoGcpBillingImport(f.db,id,now);
  const undone = await loadGcpBillingImport(f.db,id,3);
  assert.deepEqual([undone?.page,undone?.totalPages,undone?.rows,undone?.totals,undone?.parts],[1,1,[],[],[]]);
});

function comparisonSnapshot(n:number,month:string,charges:readonly [type:string,currency:string,cost:string,credit?:string][],payer=account) {
  const input=snapshot(n,undefined,month);
  const original=JSON.parse(input.parts[0]!.text.trim());
  return {...input,accountId:payer,expectedRows:charges.length,parts:[{name:'compare.jsonl',text:charges.map(([type,currency,cost,credit])=>
    JSON.stringify({...original,billing_account_id:payer,cost_type:type,currency,cost,credits:credit?[{amount:credit}]:[]})).join('\n')}]};
}

test('Google Cloud compares active adjacent invoice months for one payer and preserves exact credits, adjustments and currency gaps',async()=>{
  using f=fixture();
  const december=await f.save(comparisonSnapshot(1,'202512',[
    ['regular','USD','5','-2'],['tax','USD','0.5'],['adjustment','USD','-1'],['regular','EUR','0']
  ]));
  await f.save(comparisonSnapshot(2,'202512',[['regular','USD','999']],'AAAAAA-BBBBBB-CCCCCC'));
  const january=await f.save(comparisonSnapshot(3,'202601',[
    ['regular','USD','9','-3'],['tax','USD','1.5'],['rounding_error','USD','-0.000000001'],['regular','JPY','0']
  ]));
  const read=()=>loadGcpBillingMonthComparison(f.db,january);
  const initial=await read();
  assert.ok(initial);
  assert.deepEqual([initial.accountId,initial.current.id,initial.previous?.id,initial.previousMonth],[account,january,december,'202512']);
  assert.deepEqual(initial.gaps,[{currency:'EUR',missing:'current'},{currency:'JPY',missing:'previous'}]);
  assert.deepEqual(initial.comparisons.map(({currency,gross,credits,net})=>({currency,gross,credits,net})),[{
    currency:'USD',gross:{current:'10.499999999',previous:'4.5',delta:'5.999999999'},
    credits:{current:'-3',previous:'-2',delta:'-1'},net:{current:'7.499999999',previous:'2.5',delta:'4.999999999'}
  }]);
  assert.deepEqual(initial.comparisons[0]!.costTypes.map(row=>[row.costType,row.net.delta]),[
    ['regular','3'],['tax','1'],['adjustment','1'],['rounding_error','-0.000000001']
  ]);
  const revised=await f.save(comparisonSnapshot(4,'202512',[['regular','USD','7','-2']]));
  assert.equal((await read())?.previous?.id,revised);
  assert.equal(await loadGcpBillingMonthComparison(f.db,december),null);
  assert.equal(await undoGcpBillingImport(f.db,revised,now),true);
  assert.equal((await read())?.previous?.id,december);
  assert.deepEqual((await read())?.comparisons,initial.comparisons);
});

test('Google Cloud identifies a missing adjacent month in its original currency without treating it as zero',async()=>{
  using f=fixture();
  const current=await f.save(comparisonSnapshot(1,'202601',[['regular','USD','0']]));
  await f.save(comparisonSnapshot(2,'202511',[['regular','USD','42']]));
  const result=await loadGcpBillingMonthComparison(f.db,current);
  assert.ok(result);
  assert.deepEqual([result.previous,result.previousMonth,result.comparisons,result.gaps],
    [null,'202512',[],[{currency:'USD',missing:'previous'}]]);
});

test('Google Cloud loads only bounded monetary fields from two large active archived exports',async()=>{
  let bytes=0,reads=0;
  using f=fixture(result=>{bytes+=Buffer.byteLength(JSON.stringify(result));reads++;});
  const largeGroup=[Array(240).fill('Large service description '.repeat(40))];
  await f.save(snapshot(1,largeGroup,'202510'));
  const id=await f.save(snapshot(2,largeGroup,'202511'));
  bytes=0;
  reads=0;
  const result=await loadGcpBillingMonthComparison(f.db,id);
  assert.equal(result?.comparisons[0]?.net.delta,'0');
  assert.equal(reads,1);
  assert.ok(bytes<32*1024,`two months returned ${bytes} bytes of monetary data`);
  assert.equal(Object.hasOwn(result!.comparisons[0]!,'drivers'),false);
});

type PostedRow = {
  service?:{id?:string;description?:string} | null;
  sku?:{id?:string;description?:string} | null;
  project?:{id?:string;name?:string} | null;
  currency?:string;cost?:string;credits?:{amount:string}[];cost_type?:string;
};

function driverSnapshot(n:number,month:string,groups:PostedRow[][],payer=account) {
  const input=snapshot(n,undefined,month);
  const row=JSON.parse(input.parts[0]!.text.trim());
  return {...input,accountId:payer,expectedRows:groups.flat().length,parts:groups.map((rows,i)=>({
    name:'export-'+i+'.ndjson',
    text:(i===0?'\uFEFF':'')+rows.map(fields=>JSON.stringify({...row,billing_account_id:payer,
      service:null,sku:null,project:null,cost:'0',credits:[],...fields})).join('\r\n')+(i===0?'\r\n':'')
  }))};
}

test('Google Cloud drivers join original stable IDs across renamed labels and distinguish duplicate labels and SKU IDs',async()=>{
  using f=fixture();
  const service={id:'s1',description:'Renamed'};
  const sku={id:'meter',description:'Meter'};
  const project={id:'project-1',name:'Renamed project'};
  const prior=await f.save(driverSnapshot(1,'202510',[[{service:{...service,description:'Before'},sku,
    project:{...project,name:'Before'},cost:'3.000000001',credits:[{amount:'-1'}]}],
    [{service:{id:'s2',description:'Renamed'},sku,project:{id:'project-2',name:'Renamed project'},cost:'3'},
      {currency:'JPY',cost:'0'},{currency:'EUR',cost:'6'}]]));
  const current=await f.save(driverSnapshot(2,'202511',[
    [{service,sku,project,cost:'8.000000001',credits:[{amount:'-4'}]},
      {service,sku,project,cost_type:'tax',cost:'1.5'}],
    [{service,sku,project,cost_type:'adjustment',cost:'-0.5',credits:[{amount:'1'}]},
      {service:{id:'s2',description:'Renamed'},sku,project:{id:'project-2',name:'Renamed project'},cost:'1'},
      {service:{description:'Display only'},sku:{description:'Display only'},currency:'USD',cost:'2'},
      {currency:'JPY',cost:'1'}]
  ]));
  const result=await loadGcpBillingMonthComparison(f.db,current,{drivers:true});
  assert.equal(result?.previous?.id,prior);
  assert.deepEqual(result?.gaps,[{currency:'EUR',missing:'current'}]);
  const jpy=result?.comparisons.find(row=>row.currency==='JPY');
  assert.deepEqual(jpy?.drivers?.services.residual.net,{current:'1',previous:'0',delta:'1'});
  const usd=result?.comparisons.find(row=>row.currency==='USD')?.drivers;
  assert.ok(usd);
  assert.deepEqual(usd.services.items,[
    {id:'s1',label:'Renamed',currentAttributed:true,previousAttributed:true,gross:{current:'9.000000001',previous:'3.000000001',delta:'6'},
      credits:{current:'-3',previous:'-1',delta:'-2'},net:{current:'6.000000001',previous:'2.000000001',delta:'4'}},
    {id:'s2',label:'Renamed',currentAttributed:true,previousAttributed:true,gross:{current:'1',previous:'3',delta:'-2'},
      credits:{current:'0',previous:'0',delta:'0'},net:{current:'1',previous:'3',delta:'-2'}}
  ]);
  assert.deepEqual(usd.skus.items.map(({id,serviceId,net})=>[id,serviceId,net.delta]),[
    ['meter','s1','4'],['meter','s2','-2']
  ]);
  assert.deepEqual(usd.projects.items.map(({id,label})=>[id,label]),[
    ['project-1','Renamed project'],['project-2','Renamed project']
  ]);
  for (const dimension of Object.values(usd)) {
    assert.equal(dimension.otherCount,0);
    assert.deepEqual(dimension.unattributedRows,{current:1,previous:0});
    assert.deepEqual(dimension.residual.net,{current:'2',previous:'0',delta:'2'});
  }
});

test('Google Cloud drivers rank exact deltas and reconcile unchanged, hidden and ID-less rows in residual',async()=>{
  using f=fixture();
  const rows=Array.from({length:13},(_,i)=>({service:{id:'s'+i},cost:i===0?'9007199254740992.000000001':
    i===1?'9007199254740992.000000002':'1'}));
  await f.save(driverSnapshot(1,'202510',[[{service:{id:'unchanged'},cost:'7'},{service:{id:'gone'},cost:'4'}]]));
  const current=await f.save(driverSnapshot(2,'202511',[[...rows,{service:{id:'unchanged'},cost:'7'},
    {service:{id:'balanced'},cost:'10',credits:[{amount:'-10'}]},{cost:'2'}]]));
  const services=(await loadGcpBillingMonthComparison(f.db,current,{drivers:true}))?.comparisons[0]?.drivers?.services;
  assert.ok(services);
  assert.equal(services.items.length,12);
  assert.deepEqual(services.items.slice(0,3).map(({id,net})=>[id,net.delta]),[
    ['s1','9007199254740992.000000002'],['s0','9007199254740992.000000001'],['gone','-4']
  ]);
  assert.deepEqual(services.items.slice(0,3).map(({currentAttributed,previousAttributed})=>[currentAttributed,previousAttributed]),
    [[true,false],[true,false],[false,true]]);
  assert.equal(services.otherCount,4);
  assert.deepEqual(services.unattributedRows,{current:1,previous:0});
  assert.deepEqual(services.residual,{
    gross:{current:'21',previous:'7',delta:'14'},credits:{current:'-10',previous:'0',delta:'-10'},
    net:{current:'11',previous:'7',delta:'4'}
  });
});

test('Google Cloud drivers fall back to monetary comparison when an archive part or source row cannot be verified',async()=>{
  using f=fixture();
  const source=driverSnapshot(1,'202510',[[{service:{id:'s1',description:'Same'},cost:'2'}],[{cost:'1'}]]);
  const previous=await f.save(source);
  const current=await f.save(driverSnapshot(2,'202511',[[{service:{id:'s1',description:'Same'},cost:'10'}]]));
  const read=()=>loadGcpBillingMonthComparison(f.db,current,{drivers:true});
  assert.ok((await read())?.comparisons[0]?.drivers);
  const update=f.sql.prepare('UPDATE gcp_billing_batches SET source_parts=? WHERE id=?');
  for (const parts of [[source.parts[0]], [source.parts[0],source.parts[0]],
    [{...source.parts[0],text:'invalid NDJSON'},source.parts[1]],
    [{...source.parts[0],text:source.parts[0]!.text.replace(account,'AAAAAA-BBBBBB-CCCCCC')},source.parts[1]],
    [{...source.parts[0],text:source.parts[0]!.text.replace('"Same"','"Mismatched"')},source.parts[1]],
    [{...source.parts[0],text:source.parts[0]!.text.replace('"cost":"2"','"cost":"3"')},source.parts[1]]]) {
    update.run(JSON.stringify(parts),previous);
    const row=(await read())?.comparisons[0];
    assert.equal(row?.net.delta,'7');
    assert.equal(row?.drivers,null);
  }
  update.run(JSON.stringify(source.parts),previous);
  f.sql.prepare("UPDATE gcp_billing_batches SET report=json_set(report,'$.rows[1].row',2) WHERE id=?").run(previous);
  assert.equal((await read())?.comparisons[0]?.drivers,null);
  assert.equal((await loadGcpBillingMonthComparison(f.db,current))?.comparisons[0]?.net.delta,'7');
  f.sql.prepare("UPDATE gcp_billing_batches SET report=json_set(report,'$.rows[1].file','export-0.ndjson','$.rows[1].row',1) WHERE id=?")
    .run(previous);
  assert.equal((await read())?.comparisons[0]?.drivers,null);
});

test('Google Cloud driver reads keep revision selection and detail in one snapshot across undo and restore',async()=>{
  let reads=0;
  let undoAfterRead:string|undefined;
  using f=fixture(()=>{
    reads++;
    if (undoAfterRead) {
      f.sql.prepare("UPDATE gcp_billing_batches SET undone_at=?,source_parts=NULL,report=NULL WHERE id=?")
        .run(now.replace('.000Z','.000000Z'),undoAfterRead);
      undoAfterRead=undefined;
    }
  });
  const service={id:'s1'};
  const previous=await f.save(driverSnapshot(1,'202510',[[{service,cost:'2'}]]));
  await f.save(driverSnapshot(2,'202510',[[{service,cost:'99'}]],'AAAAAA-BBBBBB-CCCCCC'));
  const current=await f.save(driverSnapshot(3,'202511',[[{service,cost:'5'}]]));
  const revised=await f.save(driverSnapshot(4,'202510',[[{service,cost:'3'}]]));
  assert.equal(await loadGcpBillingMonthComparison(f.db,previous,{drivers:true}),null);
  const read=()=>loadGcpBillingMonthComparison(f.db,current,{drivers:true});
  reads=0;
  undoAfterRead=revised;
  const selected=await read();
  assert.equal(reads,1);
  assert.equal(selected?.previous?.id,revised);
  assert.equal(selected?.comparisons[0]?.drivers?.services.items[0]?.net.delta,'2');
  const restored=await read();
  assert.equal(restored?.previous?.id,previous);
  assert.equal(restored?.comparisons[0]?.drivers?.services.items[0]?.net.delta,'3');
});

for (const rowCount of [200,1000]) test(`Google Cloud driver reads stay bounded for two ${rowCount}-row archives`,async t=>{
  let read:unknown,reads=0,readFinished=0;
  using f=fixture(result=>{readFinished=performance.now();read=result;reads++;});
  const rows=Array.from({length:rowCount},(_,i)=>({
    service:{id:'service-'+i,description:'Service'},sku:{id:'sku',description:'Native SKU'},
    project:{id:'project-'+i,name:'Project'},cost:String(i),credits:[{amount:'-0.001'}]
  }));
  const older=driverSnapshot(1,'202510',[rows.map(row=>({...row,cost:'0'}))]);
  const newer=driverSnapshot(2,'202511',[rows]);
  // This fixture exercises both limits. Keep metadata compact enough for 1,000 native rows,
  // then fill the remaining source byte budget with a valid unrecognized column.
  for (const source of [older,newer]) {
    const part=source.parts[0]!;
    part.text=part.text.replaceAll('"description":"Service"','"description":"S"')
      .replaceAll('"description":"Native SKU"','"description":"K"').replaceAll('"name":"Project"','"name":"P"')
      .replaceAll('"service-','"s').replaceAll('"project-','"p');
    if (rowCount===1000) {
      const padding=393200-Buffer.byteLength(part.text)-11;
      assert.ok(padding > 0,`source fixture requires ${-padding} fewer bytes`);
      part.text=part.text.replace('}', ',"extra":"'+'x'.repeat(padding)+'"}');
      assert.equal(Buffer.byteLength(part.text),393200);
    }
  }
  await f.save(older);
  const current=await f.save(newer);
  const readDrivers=()=>loadGcpBillingMonthComparison(f.db,current,{drivers:true});
  await readDrivers();
  const fetchTimes:number[]=[], modelTimes:number[]=[];
  let result:Awaited<ReturnType<typeof readDrivers>>;
  for (let i=0;i<5;i++) {
    reads=0;
    const start=performance.now();
    result=await readDrivers();
    fetchTimes.push(readFinished-start);
    modelTimes.push(performance.now()-readFinished);
    assert.equal(reads,1);
  }
  const bytes=Buffer.byteLength(JSON.stringify(read));
  const median=(times:number[])=>times.sort((a,b)=>a-b)[2]!.toFixed(1);
  assert.equal(result?.comparisons[0]?.drivers?.services.items.length,12);
  assert.equal(result?.comparisons[0]?.drivers?.projects.otherCount,rowCount-12);
  assert.ok(bytes<(rowCount===1000 ? 512 : 128)*1024,`two ${rowCount}-row months returned ${bytes} bytes`);
  t.diagnostic(`${bytes} serialized bytes, ${median(fetchTimes)} ms SQLite + ${median(modelTimes)} ms model (median of five warm local runs)`);
});

test('Google Cloud does not infer zero if saved monetary rows have missing or duplicate currency totals',async()=>{
  using f=fixture();
  await f.save(comparisonSnapshot(1,'202510',[['regular','JPY','2']]));
  const id=await f.save(comparisonSnapshot(2,'202511',[['regular','USD','6']]));
  const corrupt=f.sql.prepare("UPDATE gcp_billing_batches SET report=json_set(report,'$.totals',json(?)) WHERE id=?");
  for (const totals of [null,[],Array(2).fill({currency:'USD',gross:'6',credits:'0',net:'6'}),
    [{currency:'USD',gross:'bad',credits:'0',net:'6'}]]) {
    corrupt.run(JSON.stringify(totals),id);
    const result=await loadGcpBillingMonthComparison(f.db,id,{drivers:true});
    assert.deepEqual(result?.comparisons,[]);
    assert.deepEqual(result?.gaps,[{currency:'JPY',missing:'current'},{currency:'USD',missing:'inconsistent'}]);
  }
});

test('Google Cloud driver projection preserves raw exact amount tokens and omits a structured project name',async()=>{
  using f=fixture();
  const service={id:'svc',description:'Service'};
  const project={id:'project-1'};
  const prior=driverSnapshot(1,'202510',[[{service,project,cost:'0'}]]);
  const current=driverSnapshot(2,'202511',[[{service,project,cost:'9007199254740992.000000001',
    credits:[{amount:'-9007199254740992'},{amount:'-0.000000002'}]}]]);
  const part=current.parts[0]!;
  part.text=part.text.replace('"9007199254740992.000000001"','9007199254740992.000000001')
    .replace('"-9007199254740992"','-9007199254740992').replace('"-0.000000002"','-2e-9')
    .replace('"id":"project-1"','"id":"project-1","name":{"privateMarker":"do not display"}');
  await f.save(prior);
  const id=await f.save(current);
  const result=await loadGcpBillingMonthComparison(f.db,id,{drivers:true});
  const item=result?.comparisons[0]?.drivers?.projects.items[0];
  assert.equal(item?.label,'project-1');
  assert.equal(item?.previousAttributed,true);
  assert.deepEqual(item?.net,{current:'-0.000000001',previous:'0',delta:'-0.000000001'});
  assert.doesNotMatch(JSON.stringify(result),/privateMarker|do not display/);
});

function timedDriverSnapshot(invoiceMonth:string,capturedAt:string,cost:string) {
  const source=driverSnapshot(1,invoiceMonth,[[{service:{id:'s1'},cost}]]);
  const part=source.parts[0]!;
  part.text=part.text.replace('"export_time":"2026-12-01T00:00:00Z"',
    '"export_time":"'+capturedAt+'"');
  return {...source,capturedAt};
}

test('Google Cloud withholds both monetary and driver deltas until the active June export reaches Pacific midnight',async()=>{
  using f=fixture();
  const prior=await f.save(timedDriverSnapshot('202605','2026-06-01T07:00:00Z','10'));
  const juneOpen=await f.save(timedDriverSnapshot('202606','2026-07-01T06:59:59.999999Z','12'));
  for (const options of [undefined,{drivers:true}]) {
    const result=await loadGcpBillingMonthComparison(f.db,juneOpen,options);
    assert.deepEqual(result?.incompleteMonths,['current']);
    assert.deepEqual([result?.current.id,result?.previous?.id],[juneOpen,prior]);
    assert.deepEqual(result?.comparisons,[]);
  }
  const juneClosed=await f.save(timedDriverSnapshot('202606','2026-07-01T07:00:00Z','15'));
  assert.equal(await loadGcpBillingMonthComparison(f.db,juneOpen,{drivers:true}),null);
  const closed=await loadGcpBillingMonthComparison(f.db,juneClosed,{drivers:true});
  assert.deepEqual(closed?.incompleteMonths,[]);
  assert.equal(closed?.comparisons[0]?.net.delta,'5');
  assert.equal(closed?.comparisons[0]?.drivers?.services.items[0]?.net.delta,'5');
  await undoGcpBillingImport(f.db,juneClosed,now);
  assert.deepEqual((await loadGcpBillingMonthComparison(f.db,juneOpen))?.incompleteMonths,['current']);
});

test('Google Cloud checks the preceding active capture at its own winter Pacific boundary',async()=>{
  using f=fixture();
  const december=await f.save(timedDriverSnapshot('202512','2026-01-01T07:59:59.999999Z','20'));
  const januaryOpen=await f.save(timedDriverSnapshot('202601','2026-02-01T07:59:59.999999Z','25'));
  const both=await loadGcpBillingMonthComparison(f.db,januaryOpen,{drivers:true});
  assert.deepEqual(both?.incompleteMonths,['current','previous']);
  assert.deepEqual([both?.previous?.id,both?.comparisons],[december,[]]);
  const january=await f.save(timedDriverSnapshot('202601','2026-02-01T08:00:00Z','30'));
  const open=await loadGcpBillingMonthComparison(f.db,january,{drivers:true});
  assert.deepEqual(open?.incompleteMonths,['previous']);
  assert.deepEqual([open?.previous?.id,open?.comparisons],[december,[]]);
  await f.save(timedDriverSnapshot('202512','2026-01-01T08:00:00Z','24'));
  const closed=await loadGcpBillingMonthComparison(f.db,january,{drivers:true});
  assert.deepEqual(closed?.incompleteMonths,[]);
  assert.equal(closed?.comparisons[0]?.net.delta,'6');
});

test('Google Cloud preserves a missing adjacent month when the requested capture precedes its month end',async()=>{
  using f=fixture();
  for (const month of ['202606','999912']) {
    const current=await f.save(timedDriverSnapshot(month,'2026-06-30T00:00:00Z','7'));
    const result=await loadGcpBillingMonthComparison(f.db,current,{drivers:true});
    assert.deepEqual(result?.incompleteMonths,['current']);
    assert.deepEqual([result?.previous,result?.comparisons,result?.gaps],[null,[],[{currency:'USD',missing:'previous'}]]);
  }
});
