import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import {
  loadCostAnomalyThresholds, removeCostAnomalyThreshold, saveCostAnomalyThreshold
} from '../src/lib/server/cost-anomaly-thresholds.ts';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/0059_cost_anomaly_thresholds.sql',import.meta.url),'utf8'));
  const db = { prepare(query: string) { return {
    bind: (...args: SQLInputValue[]) => ({
      all: () => ({ results: sqlite.prepare(query).all(...args) }),
      run: () => ({ meta: sqlite.prepare(query).run(...args) })
    })
  }; } } as unknown as D1Database;
  return {db, sqlite, [Symbol.dispose]: () => sqlite.close()};
}

test('saves decimal thresholds exactly, scopes reads by original currency, and rejects stale edits', async () => {
  using f = fixture();
  assert.deepEqual(await loadCostAnomalyThresholds(f.db),[]);
  assert.equal(await saveCostAnomalyThreshold(f.db,'USD','','000000001.123450','50.11'),'saved');
  assert.equal(await saveCostAnomalyThreshold(f.db,'JPY','','0','0'),'saved');
  assert.equal(await saveCostAnomalyThreshold(f.db,'USD','','20','60'),'changed');
  const [rule] = await loadCostAnomalyThresholds(f.db,['USD']);
  assert.ok(rule);
  assert.deepEqual([rule.currency,rule.minimumAbsoluteIncrease,rule.minimumRelativeIncreaseBps],['USD','1.12345',5011]);
  assert.equal(await saveCostAnomalyThreshold(f.db,'USD',rule.revision,'000000001.123450','50.11'),'saved');
  assert.equal((await loadCostAnomalyThresholds(f.db,['USD']))[0]?.revision,rule.revision);
  assert.equal(await saveCostAnomalyThreshold(f.db,'USD',rule.revision,'999999999.999999','1000.00'),'saved');
  assert.equal(await saveCostAnomalyThreshold(f.db,'USD',rule.revision,'1','50'),'changed');
  assert.equal(await removeCostAnomalyThreshold(f.db,'USD',rule.revision),false);
  const [current] = await loadCostAnomalyThresholds(f.db,['USD']);
  assert.ok(current);
  assert.equal(current.minimumAbsoluteIncrease,'999999999.999999');
  assert.equal(current.minimumRelativeIncreaseBps,100000);
  assert.equal(await removeCostAnomalyThreshold(f.db,'USD',current.revision),true);
  const remaining = await loadCostAnomalyThresholds(f.db);
  assert.deepEqual(remaining.map(({currency,minimumAbsoluteIncrease,minimumRelativeIncreaseBps}) =>
    [currency,minimumAbsoluteIncrease,minimumRelativeIncreaseBps]),[['JPY','0',0]]);
});

test('rejects invalid currencies, precision, signs and unbounded parsed percentages before writing', async () => {
  using f = fixture();
  for (const [currency,amount,percent] of [
    ['usd','1','50'],['QQQ','1','50'],['USD','-1','50'],['USD','1\n','50'],['USD','1e2','50'],
    ['USD','1000000000','50'],['USD','1.0000001','50'],['USD','1','.5'],['USD','1','-50'],
    ['USD','1','1000.01'],['USD','1','99.001'],['USD','1','50%']
  ]) {
    assert.equal(await saveCostAnomalyThreshold(f.db,currency!,'',amount!,percent!),'invalid',JSON.stringify([currency,amount,percent]));
  }
  assert.deepEqual(await loadCostAnomalyThresholds(f.db),[]);
  const write = f.sqlite.prepare('INSERT INTO cost_anomaly_thresholds VALUES (?,?,?,?)');
  for (const amount of ['.5','1.','1.5.1','1.1234567','1.10','01','1e6']) {
    assert.throws(() => write.run('USD',amount,100,'fixture'),/CHECK constraint failed/);
  }
  assert.throws(() => write.run('USD','1',1.1,'fixture'),/CHECK constraint failed/);
});
