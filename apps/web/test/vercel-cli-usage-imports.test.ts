import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {test} from 'node:test';
import {createToken} from '../../../packages/core/src/security.ts';
import {
  confirmVercelUsage,createVercelUsagePreview,listVercelUsage,loadVercelUsage,loadVercelUsageSource,undoVercelUsage
} from '../src/lib/server/vercel-cli-usage-imports.ts';

const origin = 'https://billing.example.test';
const now = '2026-12-04T10:30:00.000Z';
const scope = 'team_finops_test';
const source = JSON.stringify({
  period:{from:'2026-11-01T07:00:00.000Z',to:'2026-11-03T08:00:00.000Z'},
  context:'FinOps fixture',
  costUnit:'USD',
  services:[
    {name:'Build',product:'build',quantity:17,unit:'minutes',cost:1.25,included:false,category:'usage'},
    {name:'Fast data transfer',product:'data-transfer',quantity:0,unit:'GB',cost:0,included:true,category:'usage'}
  ],
  totals:{cost:1.25},
  breakdown:{period:'daily',data:[{periodKey:'2026-11-02',totals:{cost:1.25},
    services:[{name:'Build',product:'build',quantity:17,unit:'minutes',cost:1.25,included:false,category:'usage'}]}]}
},null,2) + '\n';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0111_vercel_usage_batches.sql',import.meta.url),'utf8'));
  const key = createToken();
  const actor = createToken();
  function prepare(query:string,args:SQLInputValue[] = []) {
    const statement = sql.prepare(query);
    return {
      bind:(...parameters:SQLInputValue[]) => prepare(query,parameters),
      first:async () => statement.get(...args) ?? null,
      all:async () => ({results:statement.all(...args).map(row=>({...row}))}),
      run:async () => ({meta:statement.run(...args)})
    };
  }
  const db = {prepare} as unknown as D1Database;
  const stage = (text=source,selected=scope) => createVercelUsagePreview(db,key,origin,actor,selected,text,now);
  const ready = async (text=source,selected=scope) => {
    const result = await stage(text,selected);
    if (result.state !== 'ready') assert.fail(JSON.stringify(result));
    return result.preview;
  };
  const save = (token:string,site=origin,session=actor,at=now) => confirmVercelUsage(db,key,site,session,token,at);
  return {db,sql,stage,ready,save,actor,[Symbol.dispose]:()=>sql.close()};
}

test('Vercel CLI data is previewed read-only and stored as an independent archived report',async () => {
  using f = fixture();
  assert.equal((await f.stage(source,'invalid account')).state,'scope');
  assert.equal((await f.stage('')).state,'invalid');
  const {token,report} = await f.ready();
  assert.equal(f.sql.prepare('SELECT count(*) n FROM vercel_usage_batches').get()?.n,0);
  assert.equal(report.totalCost,'1.25');
  assert.equal(report.rows.find(row=>row.service?.product==='data-transfer')?.service?.cost,'0');
  assert.equal((await f.save(token,'https://different.test')).state,'expired');
  assert.equal((await f.save(token,origin,createToken())).state,'expired');
  assert.equal((await f.save(token,origin,f.actor,'2026-12-04T10:45:00.000Z')).state,'expired');
  const saved = await f.save(token);
  if (saved.state !== 'saved') assert.fail(JSON.stringify(saved));
  assert.deepEqual(await f.save(token),saved);
  assert.equal(await loadVercelUsageSource(f.db,saved.id),source);
  const opened = await loadVercelUsage(f.db,saved.id,'breakdown',500);
  assert.equal(opened?.report?.page,1);
  assert.equal(opened?.report?.rows[0]?.group,'2026-11-02');
  assert.equal(opened?.report?.rows[0]?.service?.quantity,'17');
  assert.deepEqual(opened?.report?.chart,[{name:'2026-11-02',value:'1.25'}]);
  assert.equal((await listVercelUsage(f.db)).rows[0]?.scope,scope);
});

test('Vercel CLI archive deduplicates semantically identical input by scope and cannot revive an undone row',async () => {
  using f = fixture();
  const first = await f.ready();
  const duplicate = await f.ready(source.replace(/\n /g,'\n  '));
  const tokens = [first.token,duplicate.token];
  const outcomes = await Promise.all(tokens.map(token=>f.save(token)));
  const saved = outcomes.find(result=>result.state === 'saved');
  if (saved?.state !== 'saved') assert.fail(JSON.stringify(outcomes));
  assert.equal(outcomes.filter(result=>result.state === 'saved').length,1);
  assert.equal(outcomes.filter(result=>result.state === 'unchanged').length,1);
  assert.equal((await f.stage(JSON.stringify(JSON.parse(source)))).state,'unchanged');

  const otherScope = await f.ready(source,'team_other_scope');
  assert.equal((await f.save(otherScope.token)).state,'saved');
  const personalScope = await f.ready(source,'AEIIDYVk59zbFF2Sxfyxxmua');
  assert.equal((await f.save(personalScope.token)).state,'saved');
  assert.equal(await undoVercelUsage(f.db,saved.id,now),true);
  assert.equal(await undoVercelUsage(f.db,saved.id,now),true);
  assert.equal((await f.stage()).state,'undone');
  for (const token of tokens) assert.equal((await f.save(token)).state,'undone');
  assert.equal(await loadVercelUsageSource(f.db,saved.id),null);
  const opened = await loadVercelUsage(f.db,saved.id,'services',1);
  assert.equal(opened?.report,null);
  assert.equal(opened?.batch.totalCost,null);
  assert.equal(opened?.batch.context,null);
});

test('Vercel CLI detail pagination preserves the complete chart and explicit empty buckets',async () => {
  using f = fixture();
  const report = JSON.parse(source);
  const services = Array.from({length:51},(_,i) => ({...report.services[0],product:'product-' + String(i).padStart(3,'0')}));
  report.breakdown.data = [
    {periodKey:'2026-11-01',totals:{cost:1.25},services},
    {periodKey:'2026-11-02',totals:{cost:0},services:[]}
  ];
  const preview = await f.ready(JSON.stringify(report));
  const saved = await f.save(preview.token);
  if (saved.state !== 'saved') assert.fail(JSON.stringify(saved));
  const first = await loadVercelUsage(f.db,saved.id,'breakdown',1);
  const second = await loadVercelUsage(f.db,saved.id,'breakdown',2);
  assert.equal(first?.report?.pageCount,2);
  assert.equal(first.report.rows.length,50);
  assert.equal(second?.report?.rows[0]?.service?.product,'product-050');
  assert.deepEqual(second.report.rows[1],{group:'2026-11-02',groupTotal:'0',service:null});
  assert.deepEqual(second.report.chart,first.report.chart);
});
