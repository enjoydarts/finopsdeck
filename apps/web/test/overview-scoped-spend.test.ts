import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DashboardFilterState } from '../src/lib/dashboard-filters.ts';
import { loadOverviewScopedSpend } from '../src/lib/server/overview-scoped-spend.ts';

test('a joint allocation read failure keeps independently verified current project spend',async()=> {
  const project={id:'project',name:'Project fixture'};
  const currentDate='2026-11-01',previousDate='2026-10-01';
  const currentEnd='2026-11-02T00:00:00.000Z',previousEnd='2026-10-02T00:00:00.000Z';
  const rows=[{date:previousDate,chargeEnd:previousEnd,amount:'4'},{date:currentDate,chargeEnd:currentEnd,amount:'10'}]
    .map(reading=>({...reading,chargeStart:reading.date+'T00:00:00.000Z',observedAt:reading.chargeEnd,
      accountCount:1,connectionId:'selected',connectionLabel:'Selected',inputOverflow:0,
      sourceRecordKey:reading.date,currency:'USD',rules:'[]'}));
  const allocationReads:string[][]=[];
  const db={prepare(query:string) {
    return {bind(...args:string[]) {return {async all() {
      if (query.includes('WITH cutoffs AS')) {
        const dates=JSON.parse(args[0]!) as string[];
        allocationReads.push(dates);
        if (dates.includes(previousEnd)) throw new Error('fixture allocation read failure');
        return {results:[{chargeEnd:currentEnd,rules:JSON.stringify([{projectId:project.id,name:project.name,weightBps:5000}])}]};
      }
      assert.match(query,/FROM scope s LEFT JOIN accounts/);
      return {results:rows.filter(row=>row.chargeStart>=args[4]!)};
    }}; }};
  }} as unknown as D1Database;
  const filters:DashboardFilterState={active:true,invalid:false,sections:[],projects:[project],
    accounts:[{id:'selected',label:'Selected',providerId:'anthropic'}],
    filters:{connection:'selected',project:project.id,currency:'USD',from:currentDate,to:currentDate}};
  const result=await loadOverviewScopedSpend(db,filters,new Date('2026-11-04T00:00:00.000Z'));
  assert.equal(result?.state,'ready');
  assert.equal(result.series[0]?.total,'5');
  assert.equal(result.comparison?.state,'unavailable');
  assert.equal(result.comparison.reason,'source_unavailable');
  assert.deepEqual(allocationReads,[[previousEnd,currentEnd],[currentEnd]]);
});
