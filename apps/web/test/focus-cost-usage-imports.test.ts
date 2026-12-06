import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {test} from 'node:test';
import {createToken} from '../../../packages/core/src/security.ts';
import {confirmFocusCostUsageImport,createFocusCostUsagePreview,listFocusCostUsageImports,loadFocusCostUsageImport,
  loadFocusCostUsageSource,undoFocusCostUsageImport} from '../src/lib/server/focus-cost-usage-imports.ts';
import {focusCostUsageLimits} from '../src/lib/server/focus-cost-usage-format.ts';
import type {FocusCostUsageApplicability} from '../src/lib/server/focus-cost-usage-rules.ts';

const now = '2026-12-02T12:00:00.000Z';
const deliveredAt = (hour:number) => `2026-12-02T${String(hour).padStart(2,'0')}:00:00.000Z`;
const actor = {origin:'https://admin.example',actorId:'owner-one'};
const base:Record<string,string> = {
  BillingAccountId:'acct',BillingAccountName:'Engineering',InvoiceIssuerName:'Example',
  BillingCurrency:'USD',BillingPeriodStart:'2024-04-01T00:00:00Z',BillingPeriodEnd:'2024-05-01T00:00:00Z',
  ChargePeriodStart:'2024-03-30T00:00:00Z',ChargePeriodEnd:'2024-03-31T00:00:00Z',
  ChargeCategory:'Usage',ChargeClass:'Correction',ChargeDescription:'Corrected charge',
  BilledCost:'1',ListCost:'1',ContractedCost:'1',EffectiveCost:'1',HostProviderName:'Example',
  ServiceName:'VM',ServiceCategory:'Compute',ServiceProviderName:'A, B',
  SkuId:'compute',SkuPriceId:'compute-rate',PricingQuantity:'1',PricingUnit:'Hours',x_Source:'0004'
};
function csv(rows:Record<string,string>[] = [{}],sep = '\r\n',reverse = false) {
  const columns = Object.keys(base);
  if (reverse) columns.reverse();
  const cell = (value:string) => /[,"\r\n]/.test(value) ? '"' + value.replaceAll('"','""') + '"' : value;
  return [columns,...rows.map(row=>columns.map(column=>row[column] ?? base[column]!))]
    .map(record=>record.map(cell).join(',')).join(sep);
}

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0156_focus_cost_usage_archive.sql',import.meta.url),'utf8'));
  function prepare(query:string,args:SQLInputValue[] = []) {
    const statement = sql.prepare(query);
    return {
      bind:(...values:SQLInputValue[])=>prepare(query,values),
      all:async()=>({results:statement.all(...args)}),
      first:async()=>statement.get(...args) ?? null,
      run:async()=>({meta:statement.run(...args)})
    };
  }
  const db = {prepare} as unknown as D1Database;
  const key = createToken();
  const tryPreview = (source:string,hour:number,applicability?:FocusCostUsageApplicability) =>
    createFocusCostUsagePreview(db,key,{...actor,source,deliveredAt:deliveredAt(hour),applicability,now});
  const preview = async (...params:Parameters<typeof tryPreview>) => {
    const result = await tryPreview(...params);
    assert.equal(result.state,'ready',JSON.stringify(result));
    return result.preview;
  };
  const confirm = (token:string,at=now,binding=actor) => confirmFocusCostUsageImport(db,key,{...binding,token,now:at});
  async function save(token:string) {
    const result = await confirm(token);
    assert.equal(result.state,'saved',JSON.stringify(result));
    return result.id;
  }
  return {sql,db,tryPreview,preview,confirm,save,[Symbol.dispose]:()=>sql.close()};
}

test('preview is read-only and confirms exact BOM, UTF-8, currency axes, duplicate rows and numeric lexemes',async()=>{
  using f = fixture();
  const native = {BilledCost:'00001.0200E2',EffectiveCost:'0.01',ListCost:'12',ContractedCost:'-0.5',
    x_Source:'明細, "quoted"\r\npart'};
  const rows = [native,native,{BillingCurrency:'JPY',BilledCost:'0'}];
  const original = '\uFEFF' + csv(rows) + '\r\n';
  const draft = await f.preview(original,8);
  assert.equal(draft.rowCount,3);
  assert.equal(draft.sourceBytes,new TextEncoder().encode(original).byteLength);
  assert.ok(draft.validation.applicability.unknown.includes('ACCOUNT_NAMING_SUPPORTED'));
  assert.equal(draft.previous,null);
  assert.deepEqual((await listFocusCostUsageImports(f.db)).items,[]);
  const id = await f.save(draft.token);
  assert.deepEqual(await f.confirm(draft.token),{state:'saved',id});
  const stored = await loadFocusCostUsageImport(f.db,id);
  assert.equal(stored?.batch.active,true);
  assert.deepEqual(stored?.totals,draft.totals);
  assert.deepEqual(stored?.validation,draft.validation);
  assert.deepEqual(stored?.totals,[
    {currency:'JPY',BilledCost:'0',EffectiveCost:'1',ListCost:'1',ContractedCost:'1'},
    {currency:'USD',BilledCost:'204',EffectiveCost:'0.02',ListCost:'24',ContractedCost:'-1.0'}
  ]);
  assert.deepEqual(await loadFocusCostUsageSource(f.db,id),{state:'ready',source:original,csvSafe:true,contentType:'text/csv; charset=utf-8'});
  const equivalent = {...native,BilledCost:'102.00'};
  assert.deepEqual(await f.tryPreview(csv([rows[2]!,equivalent,equivalent],'\n',true),8),{state:'unchanged',id});
  assert.deepEqual(await f.tryPreview(csv([rows[2]!,equivalent]),8),{state:'conflict'});
});

test('tokens are actor/origin-bound and time-limited, and unknown or malformed declarations cannot authorize validation',async()=>{
  using f = fixture();
  const draft = await f.preview(csv(),8,{ACCOUNT_NAMING_SUPPORTED:true,REGION_SUPPORTED:false});
  assert.deepEqual(draft.validation.applicability.applicable,['ACCOUNT_NAMING_SUPPORTED']);
  assert.deepEqual(draft.validation.applicability.notApplicable,['REGION_SUPPORTED']);
  const suffix = draft.token[30] === 'a' ? 'b' : 'a';
  for (const result of [
    await f.confirm(draft.token,now,{...actor,actorId:'different-owner'}),
    await f.confirm(draft.token,now,{...actor,origin:'https://elsewhere.example'}),
    await f.confirm(draft.token.slice(0,30)+suffix+draft.token.slice(31)),
    await f.confirm(draft.token+'\n'),
    await f.confirm(draft.token,'2026-12-02T12:15:00.000Z')
  ]) assert.deepEqual(result,{state:'expired'});
  assert.deepEqual((await listFocusCostUsageImports(f.db)).items,[]);
  assert.equal((await f.tryPreview(csv(),8,{UNRECOGNIZED:true} as FocusCostUsageApplicability)).state,'applicability');
  assert.equal((await f.tryPreview(csv(),8,{ACCOUNT_NAMING_SUPPORTED:'true'} as unknown as FocusCostUsageApplicability)).state,'applicability');
  assert.equal((await f.tryPreview(csv(),13)).state,'delivery');
  assert.ok(await f.save(draft.token));
});

test('same-delivery contenders are idempotent or conflict, and old previews cannot cross any scope revision',async()=>{
  using f = fixture();
  const source = csv();
  const first = await f.preview(source,8);
  const duplicate = await f.preview(source,8);
  const different = await f.preview(csv([{BilledCost:'9'}]),8);
  const pair = await Promise.all([f.confirm(first.token),f.confirm(duplicate.token)]);
  assert.equal(pair[0]?.state,'saved');
  assert.deepEqual(pair[0],pair[1]);
  assert.deepEqual(await f.confirm(different.token),{state:'conflict'});
  const old = await f.preview(source,9);
  const replacing = await f.save((await f.preview(source,10)).token);
  assert.equal(await undoFocusCostUsageImport(f.db,replacing,now),true);
  assert.deepEqual(await f.confirm(old.token),{state:'conflict'});
  assert.deepEqual(await f.tryPreview(source,9),{state:'older'});
  assert.deepEqual(await f.tryPreview(source,10),{state:'undone'});
  assert.deepEqual(await f.tryPreview(csv([{BilledCost:'9'}]),10),{state:'conflict'});
  assert.equal((await listFocusCostUsageImports(f.db)).items.filter(batch=>batch.active).length,1);
});

test('undo erases data and restored active batches alone can download; older undone batches cannot revive',async()=>{
  using f = fixture();
  const first = await f.save((await f.preview(csv(),8)).token);
  const unsafe = csv([{x_Source:'=2'}]);
  const second = await f.preview(unsafe,9);
  const replacement = await f.save(second.token);
  assert.deepEqual(await loadFocusCostUsageSource(f.db,first),{state:'stale'});
  assert.deepEqual(await loadFocusCostUsageSource(f.db,replacement),{state:'ready',source:unsafe,csvSafe:false,contentType:'text/plain; charset=utf-8'});
  assert.equal(await undoFocusCostUsageImport(f.db,replacement,now),true);
  assert.equal(await undoFocusCostUsageImport(f.db,replacement,now),true);
  assert.deepEqual(await f.confirm(second.token),{state:'undone'});
  assert.deepEqual(await loadFocusCostUsageSource(f.db,replacement),{state:'stale'});
  assert.equal((await loadFocusCostUsageSource(f.db,first)).state,'ready');
  assert.equal((await loadFocusCostUsageImport(f.db,replacement))?.totals,null);
  assert.equal((await loadFocusCostUsageImport(f.db,replacement))?.validation,null);
  assert.equal(await undoFocusCostUsageImport(f.db,first,now),true);
  assert.deepEqual(await f.tryPreview(csv(),8),{state:'undone'});
  assert.deepEqual(await loadFocusCostUsageSource(f.db,first),{state:'stale'});
});

test('download fails closed on bounded original bytes, tampering, unknown rules and inconsistent report scope',async()=>{
  for (const [column,value,state] of [
    ['source_csv',csv([{x_Source:'あ'.repeat(focusCostUsageLimits.bytes/3+1)}]),'limit'],
    ['source_csv',csv([{BilledCost:'8'}]),'invalid'],
    ['row_count',2,'invalid'],
    ['report','{"totals":[]}', 'invalid'],
    ['validation_revision','future/1','invalid'],
    ['account_id','other','invalid']
  ] as const) {
    using f = fixture();
    const id = await f.save((await f.preview(csv(),8)).token);
    f.sql.prepare(`UPDATE focus_cost_usage_batches SET ${column}=? WHERE id=?`).run(value,id);
    assert.deepEqual(await loadFocusCostUsageSource(f.db,id),{state},column);
  }
});

test('a concurrent saved replacement fences a source read already verifying the older bytes',async()=>{
  using f = fixture();
  const original = await f.save((await f.preview(csv(),8)).token);
  const next = await f.preview(csv([{BilledCost:'9'}]),9);
  let replacementId:string|undefined;
  const db = {
    prepare(query:string) {
      const statement = f.db.prepare(query);
      return {bind:(...args:unknown[]) => {
        const bound = statement.bind(...args);
        return {first:async() => {
          const result = await bound.first();
          if (query.includes('AS rawSource')) replacementId = await f.save(next.token);
          return result;
        }};
      }};
    }
  } as unknown as D1Database;
  assert.deepEqual(await loadFocusCostUsageSource(db,original),{state:'stale'});
  assert.ok(replacementId);
  assert.equal((await loadFocusCostUsageSource(f.db,replacementId)).state,'ready');
});

test('history pagination has a stable tie-breaker and keeps undone revisions as metadata only',async()=>{
  using f = fixture();
  const ids:string[] = [];
  for (let index=0;index<22;index++) {
    ids.push(await f.save((await f.preview(csv([{BillingAccountId:'account-'+index}]),8)).token));
  }
  const undone = ids[0]!;
  assert.equal(await undoFocusCostUsageImport(f.db,undone,now),true);
  const first = await listFocusCostUsageImports(f.db);
  assert.equal(first.items.length,20);
  assert.ok(first.next);
  const second = await listFocusCostUsageImports(f.db,first.next);
  assert.equal(second.next,null);
  assert.deepEqual([...first.items,...second.items].map(item=>item.id),ids.toSorted().reverse());
  assert.equal([...first.items,...second.items].find(item=>item.id===undone)?.active,false);
  const record = f.sql.prepare('SELECT source_csv,report,applicability,source_hash,semantic_hash FROM focus_cost_usage_batches WHERE id=?').get(undone);
  assert.deepEqual({...record},{source_csv:null,report:null,applicability:null,
    source_hash:record?.source_hash,semantic_hash:record?.semantic_hash});
  assert.match(String(record?.source_hash),/^[\w-]{43}$/);
  assert.match(String(record?.semantic_hash),/^[\w-]{43}$/);
});

test('the exact UTF-8 byte budget admits a full bounded source and an oversized preview stays read-only',async()=>{
  using f = fixture();
  const empty = csv([{x_Source:''}]);
  const padding = focusCostUsageLimits.bytes-new TextEncoder().encode(empty).length;
  const extension = '界'.repeat(Math.floor(padding/3))+'a'.repeat(padding%3);
  const exact = csv([{x_Source:extension}]);
  assert.equal(new TextEncoder().encode(exact).byteLength,focusCostUsageLimits.bytes);
  assert.equal((await f.tryPreview(exact+'界',8)).state,'invalid');
  assert.deepEqual((await listFocusCostUsageImports(f.db)).items,[]);
  const id = await f.save((await f.preview(exact,8)).token);
  assert.deepEqual(await loadFocusCostUsageSource(f.db,id),{state:'ready',source:exact,csvSafe:true,contentType:'text/csv; charset=utf-8'});
});
