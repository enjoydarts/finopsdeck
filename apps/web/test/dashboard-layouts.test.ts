import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { defaultDashboardLayout, parseDashboardLayoutForm, type DashboardLayoutTarget, type DashboardWidget } from '../src/lib/dashboard-layout.ts';
import { loadDashboardLayout, writeDashboardLayout } from '../src/lib/server/dashboard-layouts.ts';

const overview = {kind:'overview'} as const;
const provider = {kind:'provider', providerId:'atlas_cloud'} as const;
const other = {kind:'provider', providerId:'openai'} as const;
const overviewIds = ['attention','financialSummary','monthOutlook','budgets','resourceOutlook','billingCycles',
  'overviewFacts','trendAndSources','observations','connectionHealth'] as const;
const providerIds = ['providerSpend','resourceSpend','providerCharts'] as const;
const reordered: DashboardWidget[] = [
  {id:'providerCharts',visible:false}, {id:'providerSpend',visible:true}, {id:'resourceSpend',visible:false}
];

function form(widgets: readonly string[] = providerIds, visible: readonly string[] = []) {
  const form = new FormData();
  form.set('intent','save');
  form.set('revision','0');
  for (const id of widgets) form.append('widget',id);
  for (const id of visible) form.append('visible',id);
  return form;
}

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  function prepare(query: string) {
    const statement = sqlite.prepare(query);
    return {bind: (...values: SQLInputValue[]) => ({
      first: () => statement.get(...values) ?? null,
      run: () => ({meta:statement.run(...values)})
    })};
  }
  return {sqlite,db:{prepare} as unknown as D1Database,[Symbol.dispose]: () => sqlite.close()};
}

test('fresh layouts preserve each dashboard’s original order with independent visible widgets', async () => {
  using f = fixture();
  for (const [target,ids] of [[overview,overviewIds],[provider,providerIds]] as const) {
    const expected = {revision:0,widgets:ids.map(id => ({id,visible:true}))};
    const initial = defaultDashboardLayout(target.kind);
    assert.deepEqual(initial,expected);
    initial.widgets[0]!.visible = false;
    assert.deepEqual(await loadDashboardLayout(f.db,target),expected);
  }
});

test('save parser preserves widget field order and accepts an empty visibility selection', () => {
  const ids = reordered.map(widget => widget.id);
  const input = form(ids,['providerSpend']);
  input.set('revision','24');
  assert.deepEqual(parseDashboardLayoutForm('provider',input),{revision:24,widgets:reordered});
  assert.deepEqual(parseDashboardLayoutForm('overview',form(overviewIds)),{
    revision:0,widgets:overviewIds.map(id => ({id,visible:false}))
  });
});

test('save parser requires an exact permutation and distinct in-scope visibility values', () => {
  for (const input of [form([]),form([...providerIds,'unknown']),form(['providerSpend','resourceSpend','providerSpend']),
    form(['providerSpend','attention','resourceSpend']),form(providerIds,['attention']),
    form(providerIds,['resourceSpend','resourceSpend'])]) {
    assert.equal(parseDashboardLayoutForm('provider',input),null);
  }
  const file = form();
  file.set('visible',new Blob(['providerSpend']));
  assert.equal(parseDashboardLayoutForm('provider',file),null);
});

test('reset ignores submitted widget fields but both actions require a single intent and canonical revision', () => {
  const reset = form(['retired'],['retired']);
  reset.set('intent','reset');
  assert.deepEqual(parseDashboardLayoutForm('provider',reset),{revision:0,widgets:null});
  for (const intent of ['save','reset']) {
    for (const revision of ['', '00','-0','-1','1.0','+1','1e2','１','4\n',' 4','9007199254740992']) {
      const input = form();
      input.set('intent',intent);
      input.set('revision',revision);
      assert.equal(parseDashboardLayoutForm('provider',input),null);
    }
    for (const field of ['intent','revision']) {
      const input = form();
      input.set('intent',intent);
      input.append(field,String(input.get(field)));
      assert.equal(parseDashboardLayoutForm('provider',input),null);
      input.delete(field);
      assert.equal(parseDashboardLayoutForm('provider',input),null);
    }
  }
  reset.set('intent','discard');
  assert.equal(parseDashboardLayoutForm('provider',reset),null);
});

test('contending saves and resets admit only the current revision per dashboard', async () => {
  using f = fixture();
  assert.equal(await writeDashboardLayout(f.db,provider,1,reordered),false);
  const results = await Promise.all([writeDashboardLayout(f.db,provider,0,reordered),writeDashboardLayout(f.db,provider,0,reordered)]);
  assert.deepEqual(results.sort(),[false,true]);
  assert.deepEqual(await loadDashboardLayout(f.db,provider),{revision:1,widgets:reordered});
  assert.equal(await writeDashboardLayout(f.db,provider,0,null),false);
  const hidden = reordered.map(widget => ({...widget,visible:false}));
  assert.equal(await writeDashboardLayout(f.db,other,0,hidden),true);
  assert.equal(await writeDashboardLayout(f.db,provider,1,null),true);
  assert.equal(await writeDashboardLayout(f.db,provider,1,reordered),false);
  assert.equal(await writeDashboardLayout(f.db,provider,0,reordered),false);
  assert.equal(f.sqlite.prepare('SELECT layout_json FROM dashboard_layouts WHERE scope=?').get('provider:atlas_cloud')?.layout_json,null);
  assert.deepEqual(await loadDashboardLayout(f.db,provider),{revision:2,widgets:providerIds.map(id => ({id,visible:true}))});
  assert.deepEqual(await loadDashboardLayout(f.db,other),{revision:1,widgets:hidden});
  assert.equal((await loadDashboardLayout(f.db,overview)).revision,0);
  assert.equal(await writeDashboardLayout(f.db,overview,0,null),true);
  assert.equal(await writeDashboardLayout(f.db,overview,0,null),false);
});

test('older widget sets keep recognized order and visibility and append new default widgets', async () => {
  using f = fixture();
  const old = {version:1,widgets:[{id:'retiredPanel',visible:true},{id:'providerCharts',visible:false}]};
  f.sqlite.prepare('INSERT INTO dashboard_layouts(scope,revision,layout_json) VALUES (?,?,?)').run('provider:atlas_cloud',7,JSON.stringify(old));
  assert.deepEqual(await loadDashboardLayout(f.db,provider),{revision:7,widgets:[
    {id:'providerCharts',visible:false},{id:'providerSpend',visible:true},{id:'resourceSpend',visible:true}
  ]});
});

test('unsupported or malformed saved layouts can be repaired using their retained revision', async () => {
  using f = fixture();
  const insert = f.sqlite.prepare('INSERT OR REPLACE INTO dashboard_layouts(scope,revision,layout_json) VALUES (?,?,?)');
  for (const data of [{version:2,widgets:reordered},{version:1,widgets:[...reordered,reordered[0]]},
    {version:1,widgets:[{id:'providerCharts',visible:'false'}]}, {version:1,widgets:null}, null]) {
    insert.run('provider:atlas_cloud',5,JSON.stringify(data));
    assert.deepEqual(await loadDashboardLayout(f.db,provider),{revision:5,widgets:providerIds.map(id => ({id,visible:true}))});
    assert.equal(await writeDashboardLayout(f.db,provider,5,reordered),true);
  }
});

test('invalid targets, revisions and incomplete direct writes leave persisted settings intact', async () => {
  using f = fixture();
  for (const target of [{kind:'bogus'}, {kind:'provider',providerId:''}, {kind:'provider',providerId:'x:y'}, {kind:'provider',providerId:'a\n'}]) {
    await assert.rejects(loadDashboardLayout(f.db,target as DashboardLayoutTarget));
    await assert.rejects(writeDashboardLayout(f.db,target as DashboardLayoutTarget,0,null));
  }
  for (const revision of [-1,1.5,Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(writeDashboardLayout(f.db,provider,revision,null));
  }
  for (const widgets of [[reordered[1]], [...reordered,reordered[0]], [{id:'unknown',visible:true}, ...reordered.slice(1)],
    [{id:'providerCharts',visible:'false'}, ...reordered.slice(1)]]) {
    await assert.rejects(writeDashboardLayout(f.db,provider,0,widgets as DashboardWidget[]));
  }
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM dashboard_layouts').get()?.n,0);
});
