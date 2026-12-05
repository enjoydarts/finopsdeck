import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {test} from 'node:test';
import {createToken} from '../../../packages/core/src/security.ts';
import {azureFocusPreviewFormLimit,confirmAzureFocusImport,createAzureFocusPreview,listAzureFocusImports,
  loadAzureFocusImport,loadAzureFocusSource,undoAzureFocusImport} from '../src/lib/server/azure-focus-imports.ts';
import {loadAzureFocusMonthComparison} from '../src/lib/server/azure-focus-month-comparison.ts';

const now = '2026-12-02T12:00:00.000Z';
const origin = 'https://admin.example';
const subscription = '/subscriptions/00000000-0000-4000-8000-000000000001';
const costRow = {
  BillingAccountId:'/providers/Microsoft.Billing/billingAccounts/12345',SubAccountId:subscription,BillingCurrency:'USD',
  BillingPeriodStart:'2026-11-01T00:00:00Z',BillingPeriodEnd:'2026-12-01T00:00:00Z',
  ChargePeriodStart:'2026-11-01T00:00:00Z',ChargePeriodEnd:'2026-11-02T00:00:00Z',ChargeCategory:'Usage',ChargeClass:'',
  ServiceName:'Azure compute',ResourceId:'',BilledCost:'0.100000001',EffectiveCost:'0.10',ContractedCost:'0.2',ListCost:'0.30'
};

function exportRun(run:number, hour:number, groups:(string | Partial<typeof costRow>)[][] = [['Azure compute']],startDate = '2026-11-01T00:00:00Z',
  endDate = '2026-12-01T00:00:00Z') {
  const parts = groups.map((group,index) => ({
    name:'part' + index + '.csv',
    text:'\uFEFF' + [Object.keys(costRow).join(','),...group.map(row => Object.values({
      ...costRow,...(typeof row === 'string' ? {ServiceName:row} : row)
    }).join(','))].join('\r\n') + '\r\n'
  }));
  const blobs = parts.map((part,i) => ({blobName:'folder/' + part.name,byteCount:Buffer.byteLength(part.text),dataRowCount:groups[i]!.length}));
  const manifest = JSON.stringify({
    manifestVersion:'2024-04-01',
    exportConfig:{exportName:'daily',resourceId:subscription + '/providers/Microsoft.CostManagement/exports/daily',
      dataVersion:'1.0r2',type:'FocusCost',granularity:'Daily'},
    runInfo:{runId:'00000000-0000-4000-8000-' + String(run).padStart(12,'0'),submittedTime:`2026-12-02T${String(hour).padStart(2,'0')}:00:00.0000000Z`,
      startDate,endDate},
    deliveryConfig:{fileFormat:'Csv',compressionMode:'None'},blobs,blobCount:blobs.length,
    byteCount:blobs.reduce((n,b) => n+b.byteCount,0),dataRowCount:groups.flat().length
  },null,2);
  return {manifest,parts};
}

const octStart='2026-10-01T00:00:00Z',octEnd='2026-10-31T00:00:00Z';
const novStart='2026-11-01T00:00:00Z',novEnd='2026-11-30T00:00:00Z';
const monthCost=(billed:string,effective:string,contracted:string,list:string)=>
  ({BilledCost:billed,EffectiveCost:effective,ContractedCost:contracted,ListCost:list});

test('compares closed Azure export months in their original FOCUS axes and reconciles each billed dimension',async()=>{
  let reads=0;
  using f=fixture(()=>{reads++;});
  const previous=await f.save(exportRun(1,6,[[
    {...monthCost('10.00000000001','2','9','12'),ServiceName:'Azure SQL',ResourceId:'resource-a'},
    {...monthCost('-0.5','0','0','0'),ChargeCategory:'Credit',ServiceName:'Azure SQL'},
    {...monthCost('0.5','0.6','0.7','0.8'),ChargeCategory:'Tax',ServiceName:'Azure SQL'},
    {...monthCost('0','0','0','0'),BillingCurrency:'EUR'},
    {...monthCost('42','42','42','42'),BillingAccountId:'/providers/Microsoft.Billing/billingAccounts/another'}
  ]],octStart,octEnd));
  const current=await f.save(exportRun(2,7,[[
    {...monthCost('8','3','8','10'),ServiceName:'Azure SQL',ResourceId:'resource-a'},
    {...monthCost('6','5','6','8'),ServiceName:'Azure compute',ResourceId:'resource-b'},
    {...monthCost('-1','0','0','0'),ChargeCategory:'Adjustment',ChargeClass:'Correction',ServiceName:''},
    {...monthCost('0','0','0','0'),BillingCurrency:'JPY'}
  ]],novStart,novEnd));
  reads=0;
  const result=await loadAzureFocusMonthComparison(f.db,current.id);
  assert.ok(result);
  assert.equal(result.state,'ready');
  assert.equal(reads,1);
  assert.deepEqual([result.current.id,result.previous?.id],[current.id,previous.id]);
  assert.deepEqual(result.gaps.map(row=>[row.billingAccountId.toLowerCase(),row.currency,row.missing]),[
    [costRow.BillingAccountId.toLowerCase(),'EUR','current'],
    [costRow.BillingAccountId.toLowerCase(),'JPY','previous'],
    ['/providers/microsoft.billing/billingaccounts/another','USD','current']
  ]);
  assert.equal(result.comparisons.length,1);
  const actual=result.comparisons[0]!;
  assert.deepEqual([actual.billed,actual.effective,actual.contracted,actual.list],[
    {current:'13',previous:'10.00000000001',delta:'2.99999999999'},
    {current:'8',previous:'2.6',delta:'5.4'},
    {current:'14',previous:'9.7',delta:'4.3'},
    {current:'18',previous:'12.8',delta:'5.2'}
  ]);
  assert.deepEqual(actual.services.items.map(row=>[row.label,row.delta]),[['Azure compute','6'],['Azure SQL','-2.00000000001']]);
  assert.deepEqual(actual.resources.items.map(row=>[row.label,row.delta]),[['resource-b','6'],['resource-a','-2.00000000001']]);
  for (const dimension of [actual.services,actual.resources]) {
    assert.deepEqual(dimension.unattributed,{current:'-1',previous:'0',delta:'-1'});
  }
  assert.deepEqual(actual.categories.items.map(row=>[row.id,row.delta]),[
    ['Usage','3.99999999999'],['Correction','-1'],['Credit','0.5'],['Tax','-0.5']
  ]);
});

test('requires closed complete Azure months, a shared export definition and active revisions',async()=>{
  using f=fixture();
  const original=exportRun(1,6,[['current']],novStart,novEnd);
  const current=await f.save(original);
  assert.equal((await loadAzureFocusMonthComparison(f.db,current.id))?.state,'missing_previous');
  const previous=await f.save(exportRun(2,7,[['previous']],octStart,octEnd));
  assert.equal((await loadAzureFocusMonthComparison(f.db,current.id))?.state,'ready');
  const superseding=exportRun(3,8,[['different export']],novStart,novEnd);
  const manifest=JSON.parse(superseding.manifest);
  manifest.exportConfig.exportName='another-export';
  manifest.exportConfig.resourceId=subscription+'/providers/Microsoft.CostManagement/exports/another-export';
  const replacement=await f.save({...superseding,manifest:JSON.stringify(manifest)});
  assert.equal(await loadAzureFocusMonthComparison(f.db,current.id),null);
  assert.equal((await loadAzureFocusMonthComparison(f.db,replacement.id))?.state,'different_export');
  assert.equal(await undoAzureFocusImport(f.db,replacement.id,now),true);
  assert.equal((await loadAzureFocusMonthComparison(f.db,current.id))?.previous?.id,previous.id);
  const partial=await f.save(exportRun(4,9,[['partial']],novStart,'2026-11-29T00:00:00Z'));
  assert.equal((await loadAzureFocusMonthComparison(f.db,partial.id))?.state,'ineligible');
  const early=exportRun(5,9,[['published early']],novStart,novEnd);
  const earlyManifest=JSON.parse(early.manifest);
  earlyManifest.runInfo.submittedTime='2026-11-30T23:59:59.9999999Z';
  // A separate account-free fixture represents a saved run whose actual execution preceded the close.
  using isolated=fixture();
  const earlyBatch=await isolated.save({...early,manifest:JSON.stringify(earlyManifest)});
  assert.equal((await loadAzureFocusMonthComparison(isolated.db,earlyBatch.id))?.state,'ineligible');
});

test('a leap-February Azure export keeps explicit zeros, repeated rows and exact omitted-driver amounts',async()=>{
  using f=fixture();
  const rootScope=costRow.BillingAccountId;
  const charge=(n:number,amount:string)=>({...monthCost(amount,amount,amount,amount),ServiceName:'service-'+n,ResourceId:'resource-'+n});
  const zero={...monthCost('0','0','0','0'),BillingCurrency:'JPY'};
  const janRows=Array.from({length:15},(_,i)=>charge(i,'1'));
  const febRows=Array.from({length:15},(_,i)=>charge(i,String(i+2)));
  const january=await f.save(exportRun(1,6,[[...janRows,zero]],'2024-01-01T00:00:00Z','2024-01-31T00:00:00Z'));
  const february=await f.save(exportRun(2,7,[[...febRows,febRows.at(-1)!,{...zero,BillingAccountId:rootScope.toLowerCase()}]],
    '2024-02-01T00:00:00Z','2024-02-29T00:00:00Z'));
  const result=await loadAzureFocusMonthComparison(f.db,february.id);
  assert.equal(result?.state,'ready');
  assert.equal(result?.previous?.id,january.id);
  assert.deepEqual(result?.gaps,[]);
  assert.deepEqual(result?.comparisons.map(row=>[row.currency,row.billed.delta]),[['JPY','0'],['USD','136']]);
  const usd=result?.comparisons.find(row=>row.currency==='USD');
  for (const breakdown of [usd?.services,usd?.resources]) {
    assert.equal(breakdown?.items.length,12);
    assert.deepEqual(breakdown?.other,{count:3,current:'9',previous:'3',delta:'6'});
    assert.equal(breakdown?.items[0]?.delta,'31');
  }
});

test('Azure comparison reports its partition limit and never returns a partial sum',async()=>{
  using f=fixture();
  await f.save(exportRun(1,6,[['previous']],octStart,octEnd));
  const rows=Array.from({length:65},(_,i)=>({...costRow,BillingAccountId:'/providers/Microsoft.Billing/billingAccounts/partition'+i}));
  const current=await f.save(exportRun(2,7,[rows],novStart,novEnd));
  const result=await loadAzureFocusMonthComparison(f.db,current.id);
  assert.deepEqual([result?.state,result?.comparisons,result?.gaps],['too_many_partitions',[],[]]);
});

test('withholds an Azure comparison when archived manifests lack recognized matching granularity',async()=>{
  for (const granularity of [undefined,false,'Monthly'] as const) {
    using f=fixture();
    const first=exportRun(1,6,[['previous']],octStart,octEnd);
    const later=exportRun(2,7,[['current']],novStart,novEnd);
    for (const source of granularity==='Monthly' ? [first] : [first,later]) {
      const manifest=JSON.parse(source.manifest);
      manifest.exportConfig.granularity=granularity;
      source.manifest=JSON.stringify(manifest);
    }
    await f.save(first);
    const current=await f.save(later);
    const comparison=await loadAzureFocusMonthComparison(f.db,current.id);
    assert.deepEqual([comparison?.state,comparison?.comparisons],['different_export',[]]);
  }
});

test('groups subscription ARM resource ID casing while preserving opaque resource names',async()=>{
  using f=fixture();
  const arm=subscription+'/resourceGroups/Prod/providers/Microsoft.Compute/virtualMachines/web';
  await f.save(exportRun(1,6,[[{ResourceId:arm},{ResourceId:'Vendor/Deployment'}]],octStart,octEnd));
  const current=await f.save(exportRun(2,7,[[{ResourceId:arm.toLowerCase()},{ResourceId:'vendor/deployment'}]],novStart,novEnd));
  const comparison=await loadAzureFocusMonthComparison(f.db,current.id);
  const resources=comparison?.comparisons[0]?.resources.items;
  assert.deepEqual(resources?.map(row=>[row.label,row.delta]),[
    ['Vendor/Deployment','-0.100000001'],['vendor/deployment','0.100000001'],[arm.toLowerCase(),'0']
  ]);
});

function fixture(observeRead?:(result:unknown)=>void) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0067_azure_focus_imports.sql',import.meta.url),'utf8'));
  function prepare(query:string,args:SQLInputValue[] = []) {
    const statement = sql.prepare(query);
    return {
      bind:(...values:SQLInputValue[]) => prepare(query,values),
      all:async () => {
        const results=statement.all(...args);
        observeRead?.(results);
        return {results};
      },
      first:async () => {
        const result=statement.get(...args) ?? null;
        observeRead?.(result);
        return result;
      },
      run:async () => ({meta:statement.run(...args)})
    };
  }
  const db = {prepare} as unknown as D1Database;
  const key = createToken();
  const tryPreview = (source:ReturnType<typeof exportRun>) => createAzureFocusPreview(db,key,origin,source,now);
  const confirm = (token:string,when=now) => confirmAzureFocusImport(db,key,origin,token,when);
  async function preview(source:ReturnType<typeof exportRun>) {
    const result = await tryPreview(source);
    if (result.state !== 'ready') assert.fail(JSON.stringify(result));
    return result.preview;
  }
  async function save(source:ReturnType<typeof exportRun>) {
    const draft = await preview(source);
    const result = await confirm(draft.token);
    if (result.state !== 'saved') assert.fail(JSON.stringify(result));
    return {draft,id:result.id};
  }
  return {db,key,tryPreview,confirm,preview,save,[Symbol.dispose]:() => sql.close()};
}

test('the last page transfers only its rows and keeps the four archived FOCUS amounts',async()=>{
  let bytes=0;
  let reads=0;
  using f=fixture(result=>{bytes+=Buffer.byteLength(JSON.stringify(result));reads++;});
  const large='Azure synthetic service '.repeat(45);
  const {id}=await f.save(exportRun(1,8,[Array(150).fill(large),[{ServiceName:'final row',BilledCost:'-0.25',
    EffectiveCost:'0',ContractedCost:'0.3',ListCost:'0.5'}]]));
  bytes=0;
  reads=0;
  const final=await loadAzureFocusImport(f.db,id,999);
  assert.deepEqual([final?.page,final?.totalPages,final?.rows.map(row=>[row.service,row.file,row.row])],[4,4,[['final row','part1.csv',2]]]);
  assert.deepEqual(final?.totals.map(row=>[row.billed,row.effective,row.contracted,row.list]),[['14.75000015','15','30.3','45.5']]);
  assert.deepEqual(final?.parts.map(part=>part.name),['part0.csv','part1.csv']);
  assert.equal(reads,1);
  assert.ok(bytes<8192,`one detail row returned ${bytes} bytes from D1`);
  assert.equal((await loadAzureFocusImport(f.db,id,Number.NaN))?.page,1);
  assert.equal(await loadAzureFocusImport(f.db,'missing'),null);
  await undoAzureFocusImport(f.db,id,now);
  const undone=await loadAzureFocusImport(f.db,id,4);
  assert.deepEqual([undone?.page,undone?.totalPages,undone?.rows,undone?.totals,undone?.parts],[1,1,[],[],[]]);
});

test('a header-only Azure FOCUS archive retains one empty detail page',async()=>{
  using f=fixture();
  const {id}=await f.save(exportRun(1,8,[[]]));
  const detail=await loadAzureFocusImport(f.db,id,999);
  assert.deepEqual([detail?.batch.active,detail?.batch.rowCount,detail?.page,detail?.totalPages,detail?.rows,detail?.totals],
    [true,0,1,1,[],[]]);
  assert.deepEqual(detail?.parts.map(part=>part.name),['part0.csv']);
});

test('confirmation keeps original files and separates same-currency billing periods across pages with an idempotent retry',async () => {
  using f = fixture();
  const source = exportRun(1,8,[Array(50).fill('compute'),[{ServiceName:'=unsafe',
    BillingPeriodStart:'2026-10-01T00:00:00Z',BillingPeriodEnd:'2026-11-01T00:00:00Z',
    ChargePeriodStart:'2026-10-15T00:00:00Z',ChargePeriodEnd:'2026-10-16T00:00:00Z'}]],'2026-10-01T00:00:00Z');
  const draft = await f.preview(source);
  assert.equal(draft.previous,null);
  assert.equal(draft.rowCount,51);
  assert.equal(draft.rows.length,50);
  assert.deepEqual((await listAzureFocusImports(f.db)).items,[]);
  const [first,retry] = await Promise.all([f.confirm(draft.token),f.confirm(draft.token)]);
  if (first.state !== 'saved') assert.fail(JSON.stringify(first));
  assert.deepEqual(retry,first);
  assert.deepEqual(await loadAzureFocusSource(f.db,first.id),{source:source.manifest,csvSafe:true});
  assert.deepEqual(await loadAzureFocusSource(f.db,first.id,'part0.csv'),{source:source.parts[0]!.text,csvSafe:true});
  assert.deepEqual(await loadAzureFocusSource(f.db,first.id,'part1.csv'),{source:source.parts[1]!.text,csvSafe:false});
  assert.equal(await loadAzureFocusSource(f.db,first.id,'folder/part0.csv'),null);
  assert.equal(await loadAzureFocusSource(f.db,first.id,''),null);
  const page = await loadAzureFocusImport(f.db,first.id,2);
  assert.equal(page?.page,2);
  assert.equal(page?.totalPages,2);
  assert.equal(page?.rows.length,1);
  assert.deepEqual(page?.totals.toSorted((a,b)=>a.billingStart.localeCompare(b.billingStart)),[
    {currency:'USD',billingStart:'2026-10-01T00:00:00Z',billingEnd:'2026-11-01T00:00:00Z',
      billed:'0.100000001',effective:'0.1',contracted:'0.2',list:'0.3'},
    {currency:'USD',billingStart:'2026-11-01T00:00:00Z',billingEnd:'2026-12-01T00:00:00Z',
      billed:'5.00000005',effective:'5',contracted:'10',list:'15'}
  ]);
  assert.equal(page?.batch.active,true);
});

test('new confirmed delivery of identical rows advances the watermark and excludes a delayed changed run',async () => {
  using f = fixture();
  const original = exportRun(1,7);
  const first = await f.save(original);
  assert.deepEqual(await f.tryPreview(original),{state:'unchanged'});
  const delayed = await f.preview(exportRun(2,8,[['different']]));
  const later = await f.save(exportRun(3,9));
  assert.equal(later.draft.previous?.id,first.id);
  assert.deepEqual(await f.confirm(delayed.token),{state:'conflict'});
  assert.deepEqual(await f.tryPreview(exportRun(2,8,[['different']])),{state:'older'});
  assert.deepEqual(await f.tryPreview(exportRun(3,10,[['changed run']])),{state:'older'});
  assert.deepEqual((await listAzureFocusImports(f.db)).items.filter(item=>item.active).map(item=>item.id),[later.id]);
});

test('concurrent previews serialize by exact interval, undo wipes files and invalidates previews even after restoring prior state',async () => {
  using f = fixture();
  const {id} = await f.save(exportRun(1,7));
  const a = await f.preview(exportRun(2,8,[['a']]));
  const b = await f.preview(exportRun(3,9,[['b']]));
  const saved = await Promise.all([f.confirm(a.token),f.confirm(b.token)]);
  assert.deepEqual(saved.map(s=>s.state).sort(),['conflict','saved']);
  const index = saved.findIndex(s=>s.state==='saved');
  const winner = saved[index]!;
  if (winner.state !== 'saved') assert.fail();
  const beforeUndo = await f.preview(exportRun(4,10));
  const overlap = await f.save(exportRun(5,6,[['independent']],'2026-10-31T00:00:00Z'));
  assert.equal(overlap.draft.previous,null);
  assert.equal(await undoAzureFocusImport(f.db,winner.id,now),true);
  assert.deepEqual(await f.confirm(index===0 ? a.token : b.token),{state:'undone'});
  assert.deepEqual(await f.confirm(beforeUndo.token),{state:'conflict'});
  assert.equal(await loadAzureFocusSource(f.db,winner.id),null);
  assert.equal(await loadAzureFocusSource(f.db,winner.id,'part0.csv'),null);
  assert.deepEqual((await loadAzureFocusImport(f.db,winner.id))?.rows,[]);
  assert.deepEqual((await listAzureFocusImports(f.db)).items.filter(item=>item.active).map(item=>item.id).sort(),[id,overlap.id].sort());
});

test('token origin, TTL, byte guard and submittedTime seven-decimal precision are enforced',async () => {
  using f = fixture();
  const input = exportRun(1,12);
  const draft = await f.preview(input);
  assert.deepEqual(await confirmAzureFocusImport(f.db,f.key,'https://other.example',draft.token,now),{state:'expired'});
  assert.deepEqual(await f.confirm(draft.token,'2026-12-02T12:15:00.000Z'),{state:'expired'});
  assert.deepEqual(await f.confirm(draft.token.slice(0,-10)+'abcdefghij'),{state:'expired'});
  assert.deepEqual(await f.confirm('a'.repeat(azureFocusPreviewFormLimit+1)),{state:'expired'});
  // Quoted control characters expand in the archived JSON, even when the upload itself fits.
  assert.deepEqual(await f.tryPreview(exportRun(2,7,[['meter' + '\u001f'.repeat(160_000)]])),{state:'limit'});
  assert.equal((await f.tryPreview({...input,manifest:input.manifest.replace('12:00:00.0000000Z','12:00:00.0000001Z')})).state,'invalid');
  assert.deepEqual((await listAzureFocusImports(f.db)).items,[]);
});

test('preview seals the exact validated input even if its caller reuses the upload object',async () => {
  using f = fixture();
  const input = exportRun(1,7);
  const preview = f.preview(input);
  Object.assign(input,exportRun(2,8,[['changed']]));
  const draft = await preview;
  const result = await f.confirm(draft.token);
  if (result.state !== 'saved') assert.fail(JSON.stringify(result));
  const details = await loadAzureFocusImport(f.db,result.id);
  assert.equal(details?.batch.runId,draft.runId);
  assert.deepEqual(details?.rows,draft.rows);
});

test('delivered runs within one millisecond retain Azure ordering and history advances across equal creation times',async () => {
  using f = fixture();
  const ids:string[] = [];
  for (let tick=1;tick<=21;tick++) {
    const input = exportRun(tick,7);
    input.manifest = input.manifest.replace('07:00:00.0000000Z','07:00:00.' + String(tick).padStart(7,'0') + 'Z');
    const {id} = await f.save(input);
    ids.push(id);
  }
  const delayed = exportRun(30,7);
  delayed.manifest = delayed.manifest.replace('07:00:00.0000000Z','07:00:00.0000015Z');
  assert.deepEqual(await f.tryPreview(delayed),{state:'older'});
  const first = await listAzureFocusImports(f.db);
  assert.equal(first.items.length,20);
  assert.ok(first.next);
  const last = await listAzureFocusImports(f.db,first.next);
  assert.equal(last.before,first.next);
  assert.equal(last.next,null);
  assert.deepEqual([...first.items,...last.items].map(batch=>batch.id).sort(),ids.sort());
});
