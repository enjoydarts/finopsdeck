import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { NeonComputeQuote } from '../src/lib/server/neon-compute-quote.ts';
import { neonComputeCycleForecast, type NeonCycleProjection } from '../src/lib/server/neon-compute-cycle-model.ts';
import { loadNeonComputeEstimate } from '../src/lib/server/neon-compute-estimate.ts';
import { loadNeonComputeCycleIssues, recordNeonComputeCycleIssue, recordNeonComputeCycleOutcome } from '../src/lib/server/neon-compute-cycle-issues.ts';

const id = 'neon-1';
const start = '2027-01-11T00:00:00.000Z';
const end = '2027-02-11T00:00:00.000Z';
const checked = '2027-01-19T02:00:00.000Z';
const opened = '2027-01-19T01:00:00.000Z';
const closed = '2027-02-11T02:00:00.000Z';
const usd = (amount:string) => ({amount,currency:'USD'} as const);

function quote(start:string,end:string,observedAt:string,periodEnd:string|null, cuSeconds = '3600'):NeonComputeQuote {
  const first = Date.parse(start);
  const days = (Date.parse(end)-first) / 86_400_000;
  const rate = {...usd('0.106'),effectiveDate:'2025-11-03',sourceUrl:'https://neon.com/blog/major-compute-price-reduction-on-neon'};
  const amount = String(Number(cuSeconds) * days * 106 / 3_600_000);
  return {
    method:'neon_compute_public_list_price',start:start.slice(0,10),end:end.slice(0,10),periodStart:start,periodEnd,
    plan:'launch',observedAt,rate,total:{projectCount:1,cuSeconds:String(Number(cuSeconds)*days),estimatedCost:usd(amount)},
    projects:[{id:'blue-1',cuSeconds:String(Number(cuSeconds)*days),estimatedCost:usd(amount)}],
    daily:Array.from({length:days},(_,i)=>({
      date:new Date(first + i*86_400_000).toISOString().slice(0,10),cuSeconds,
      estimatedCost:usd(String(Number(cuSeconds) * 106 / 3_600_000))
    }))
  };
}

function store(seedLegacy?: (db:DatabaseSync) => void) {
  const sqlite = new DatabaseSync(':memory:');
  for (const migration of ['0001_initial','0140_neon_compute_quotes','0141_neon_compute_cycle_issues']) {
    sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/'+migration+'.sql',import.meta.url),'utf8'));
  }
  sqlite.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES ('neon-1','neon','Neon','connected','2027-01-01',0);
    INSERT INTO credentials(connection_id,encrypted) VALUES ('neon-1','test-ciphertext');`);
  seedLegacy?.(sqlite);
  sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/0144_neon_organization_compute.sql',import.meta.url),'utf8'));
  const db = {prepare(text:string) {
    const statement = sqlite.prepare(text);
    return {bind(...args:SQLInputValue[]){
      return {first:()=>statement.get(...args) ?? null,all:()=>({results:statement.all(...args)}),run:()=>({meta:statement.run(...args)})};
    }};
  }, async batch(statements:{run:()=>unknown}[]) {
    sqlite.exec('BEGIN');
    try {
      const results = statements.map(statement=>statement.run());
      sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw error;
    }
  }} as unknown as D1Database;
  const save = (data:NeonComputeQuote,eligible = 1) => {
    sqlite.prepare(`INSERT OR REPLACE INTO neon_organization_compute_quotes
      SELECT id,generation,?,?,? FROM connections WHERE id = ?`).run(data.observedAt,JSON.stringify(data),eligible,id);
  };
  return {sqlite,db,save};
}

const openQuote = () => quote(start,'2027-01-19T00:00:00.000Z',opened,null);
function projection(open:NeonComputeQuote):NeonCycleProjection {
  return {
    state:'ready',method:'neon_compute_cycle_daily_mean_v1',quoteMethod:open.method,plan:open.plan,
    rate:open.rate,projectIds:open.projects.map(project=>project.id),periodStart:start,periodEnd:end,
    issuedAt:checked,quoteObservedAt:open.observedAt,boundaryEvidenceAt:'2027-01-19T01:45:00.000Z',
    observedStart:open.start,observedEnd:open.end,observedDays:8,remainingDays:23,observed:usd('0.848'),
    remaining:usd('2.438'),forecast:usd('3.286'),scenarioRange:{low:usd('3.286'),high:usd('3.286')}
  };
}

test('a migrated quote and receipt stay private when a verified receipt is issued for the same period',async()=>{
  const open = openQuote();
  const issued = projection(open);
  const legacy = JSON.stringify({...issued,issuedAt:opened});
  const {sqlite,db,save} = store(sql=>{
    sql.prepare(`INSERT INTO neon_compute_quotes (connection_id,generation,requested_at,quote,cycle_eligible)
      SELECT id,generation,?,?,1 FROM connections WHERE id = ?`).run(opened,JSON.stringify(open),id);
    sql.prepare(`INSERT INTO neon_compute_cycle_issues (connection_id,generation,period_end,issued_at,forecast)
      SELECT id,generation,?,?,? FROM connections WHERE id = ?`).run(end,opened,legacy,id);
  });
  using connection = sqlite;
  assert.deepEqual(await loadNeonComputeCycleIssues(db,id,new Date(checked)),[]);
  assert.equal((await loadNeonComputeEstimate(db,id))?.quote,null);
  assert.equal(await recordNeonComputeCycleIssue(db,id,open,issued),false);
  const full = quote(start,end,closed,end,'7200');
  save(full);
  assert.equal(await recordNeonComputeCycleOutcome(db,id,full),false);
  save(open);
  assert.equal(await recordNeonComputeCycleIssue(db,id,open,issued),true);
  assert.equal(await recordNeonComputeCycleIssue(db,id,open,{...issued,issuedAt:closed}),false);
  assert.deepEqual((await loadNeonComputeCycleIssues(db,id,new Date(closed))).map(i=>i.issuedAt),[checked]);
  connection.prepare('UPDATE neon_compute_quotes SET quote=? WHERE connection_id=?').run(JSON.stringify(full),id);
  assert.equal(await recordNeonComputeCycleOutcome(db,id,full),false);
  assert.deepEqual((await loadNeonComputeEstimate(db,id))?.quote,open);
  save(full);
  assert.equal(await recordNeonComputeCycleOutcome(db,id,full),true);
  const retained = connection.prepare('SELECT forecast,outcome FROM neon_compute_cycle_issues WHERE connection_id=?').get(id);
  assert.equal(retained?.forecast,legacy);
  assert.equal(retained?.outcome,null);
});

test('Neon issue writes require the exact current eligible quote and keep the first forecast',async()=>{
  const {sqlite,db,save} = store();
  using connection = sqlite;
  const open = openQuote();
  const issued = projection(open);
  save(open,0);
  assert.equal(await recordNeonComputeCycleIssue(db,id,open,issued),false);
  save(open);
  assert.equal(await recordNeonComputeCycleIssue(db,id,{...open,observedAt:'2027-01-19T01:15:00.000Z'},issued),false);
  assert.equal(await recordNeonComputeCycleIssue(db,id,open,issued),true);
  assert.equal(await recordNeonComputeCycleIssue(db,id,open,{...issued,issuedAt:'2027-01-19T02:01:00.000Z'}),false);
  const [stored] = await loadNeonComputeCycleIssues(db,id,new Date(checked));
  assert.deepEqual(stored,{issuedAt:checked,periodStart:start,periodEnd:end,forecast:usd('3.286'),score:null});
  assert.deepEqual(await loadNeonComputeCycleIssues(db,id,new Date(opened)),[]);
  connection.exec("UPDATE connections SET generation = generation + 1 WHERE id = 'neon-1'");
  assert.deepEqual(await loadNeonComputeCycleIssues(db,id,new Date(checked)),[]);
  assert.equal(await recordNeonComputeCycleIssue(db,id,open,issued),false);
});

test('Neon records closed measured compute against the retained issue and preserves both on incompatible reads',async()=>{
  const {sqlite,db,save} = store();
  using connection = sqlite;
  const open = openQuote();
  save(open);
  assert.equal(await recordNeonComputeCycleIssue(db,id,open,projection(open)),true);
  const full = quote(start,end,closed,end,'7200');
  const incompatible = {...full,projects:[{...full.projects[0]!,id:'blue-2'}]};
  save(incompatible);
  assert.equal(await recordNeonComputeCycleOutcome(db,id,incompatible),false);
  assert.equal(await recordNeonComputeCycleOutcome(db,id,full),false,'a stale closed quote cannot score');
  save(full);
  assert.equal(await recordNeonComputeCycleOutcome(db,id,full),true);
  const score = {issuedAt:checked,observedAt:closed,periodStart:start,periodEnd:end,
    predicted:usd('3.286'),actual:usd('6.572'),absoluteError:usd('3.286')};
  assert.deepEqual((await loadNeonComputeCycleIssues(db,id,new Date(closed)))[0]?.score,score);
  assert.equal(await recordNeonComputeCycleOutcome(db,id,full),false,'a repeated receipt is idempotent');
  save(incompatible);
  assert.equal(await recordNeonComputeCycleOutcome(db,id,incompatible),false);
  assert.deepEqual((await loadNeonComputeCycleIssues(db,id,new Date(closed)))[0]?.score,score);
  const correctedAt = '2027-02-11T03:00:00.000Z';
  const corrected = quote(start,end,correctedAt,end,'0');
  save(corrected);
  assert.equal(await recordNeonComputeCycleOutcome(db,id,corrected),true);
  save(full);
  assert.equal(await recordNeonComputeCycleOutcome(db,id,full),false,'an older receipt cannot replace the correction');
  assert.deepEqual((await loadNeonComputeCycleIssues(db,id,new Date(correctedAt)))[0]?.score,{
    ...score,observedAt:correctedAt,actual:usd('0'),absoluteError:usd('3.286')
  });
  connection.exec("UPDATE connections SET status='paused' WHERE id='neon-1'");
  assert.deepEqual(await loadNeonComputeCycleIssues(db,id,new Date(closed)),[]);
});

test('Neon issuance prunes to two cycles without replacing a later artifact',async()=>{
  const {sqlite,db,save} = store();
  using connection = sqlite;
  for (const [periodStart,periodEnd] of [[start,end],[end,'2027-03-11T00:00:00.000Z'],
    ['2027-03-11T00:00:00.000Z','2027-04-11T00:00:00.000Z']]) {
    const cutoff = Date.parse(periodStart) + 8*86_400_000;
    const observedAt = new Date(cutoff + 3_600_000).toISOString();
    const issueTime = new Date(cutoff+2*3_600_000);
    const selected = quote(periodStart,new Date(cutoff).toISOString(),observedAt,null);
    save(selected);
    const forecast = neonComputeCycleForecast(selected,{periodStart,periodEnd,evidenceAt:observedAt},issueTime);
    assert.equal(forecast.state,'ready');
    assert.equal(await recordNeonComputeCycleIssue(db,id,selected,forecast),true);
  }
  assert.deepEqual((await loadNeonComputeCycleIssues(db,id,new Date('2027-03-20'))).map(issue=>issue.periodEnd),
    ['2027-04-11T00:00:00.000Z','2027-03-11T00:00:00.000Z']);
  assert.equal(connection.prepare("SELECT count(*) AS total FROM neon_organization_compute_cycle_issues WHERE connection_id = ?").get(id)?.total,2);
});
