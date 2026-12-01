import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { scopedMetricRefreshWrites } from '../src/lib/server/account-resources.ts';

test('a complete source retires only its own older current resource metrics and keeps the archive',() => {
  using sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0001_initial.sql',import.meta.url),'utf8'));
  const previous='2026-11-30T03:00:00.000Z', observedAt='2026-12-01T03:00:00.000Z';
  sql.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES ('demo','supabase','fixture','connected',?,0,'lease')`).run(previous);
  const samples = [
    ['organization/active/plan/pro','supabase.organization_plan_active',previous],
    ['organization/active/plan/team','supabase.organization_plan_active',observedAt],
    ['organization/active-other/plan/pro','supabase.organization_plan_active',previous],
    ['organization/active','supabase.function_count_limit',previous],
    ['project/a','supabase.filesystem_used_bytes',previous],
    ['project/a','supabase.api_requests',previous],
    ['project/b','supabase.api_requests',previous]
  ];
  for (const table of ['observations','metric_current']) {
    const insert = sql.prepare(`INSERT INTO ${table}
      (connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,observed_at)
      VALUES ('demo',?,?,'gauge','7','count','api','actual','resource','complete',?)`);
    for (const sample of samples) insert.run(...sample);
  }
  const db = {prepare(query:string) {return {bind(...args:SQLInputValue[]) {return {run:() => sql.prepare(query).run(...args)};}};}} as unknown as D1Database;
  const scopes=[
    {resourceId:'organization/active/plan',metricIds:['supabase.organization_plan_active'],descendants:true as const},
    {resourceId:'project/a',metricIds:['supabase.api_requests']}
  ];
  const select = sql.prepare('SELECT resource_id,metric_id,observed_at FROM metric_current ORDER BY resource_id,metric_id');
  const job={connectionId:'demo',generation:0,leaseToken:'lease',observedAt};
  for(const write of scopedMetricRefreshWrites(db,{...job,leaseToken:'expired'},scopes)) write.run();
  assert.equal(select.all().length,samples.length);
  for(const write of scopedMetricRefreshWrites(db,job,scopes)) write.run();
  assert.deepEqual(new Set(select.all().map(row=>JSON.stringify(Object.values(row)))),
    new Set(samples.filter((_,index)=>index!==0 && index!==5).map(row=>JSON.stringify(row))));
  assert.equal(sql.prepare('SELECT count(*) FROM observations').get()?.['count(*)'],samples.length);
});
