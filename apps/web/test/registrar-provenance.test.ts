import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

test('migration archives unsupported NameSilo currencies and account-scoped AI/ML key credits',()=>{
  using db=new DatabaseSync(':memory:');
  const migrate=(name:string)=>db.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  for(const name of ['0001_initial','0005_notification_channels','0007_balance_rules','0014_collection_history','0020_observation_period_identity'])migrate(name);
  db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('silo','namesilo','test','connected','2026-11-30',0),('other','dynadot','test','connected','2026-11-30',0),('ai','aimlapi','test','connected','2026-11-30',0)`);
  for(const table of ['observations','metric_current']){
    const write=db.prepare(`INSERT INTO ${table} (connection_id,resource_id,metric_id,kind,value,unit,currency,
      source,quality,coverage,completeness,observed_at) VALUES
      (?,'account',?,'balance',?,'money',?,?,'actual','account','complete','2026-11-30T00:00:00Z')`);
    write.run('silo','namesilo.account_balance','9.95','EUR','api');
    write.run('silo','namesilo.account_balance','0','USD','api');
    write.run('silo','namesilo.account_balance','3','JPY','fixture');
    write.run('other','dynadot.account_balance','7','EUR','api');
    write.run('ai','aimlapi.balance_credits','2','','api');
    write.run('ai','aimlapi.wallet_balance','3','USD','api');
  }
  db.exec(`INSERT INTO alerts (id,connection_id,kind,created_at) VALUES ('a1','silo','low_balance','2026-11-30T00:00:00Z');
    INSERT INTO balance_rules (connection_id,revision,resource_id,metric_id,currency,threshold,notify,active_alert_id)
    VALUES ('silo','v1','account','namesilo.account_balance','EUR','10',0,'a1')`);
  migrate('0048_provider_currency_scope_provenance');
  for(const table of ['observations','metric_current']){
    assert.deepEqual(db.prepare(`SELECT connection_id,value,currency FROM ${table} ORDER BY connection_id,currency`).all().map(Object.values),
      [['ai','3','USD'],['other','7','EUR'],['silo','3','JPY'],['silo','0','USD']]);
  }
  assert.deepEqual(db.prepare('SELECT connection_id,value,currency FROM unverified_provider_currency_scope_0048 ORDER BY connection_id').all().map(Object.values),
    [['ai','2',''],['silo','9.95','EUR']]);
  assert.deepEqual(db.prepare('SELECT currency,threshold,active_alert_id FROM unverified_balance_rules_0048').all().map(Object.values),[['EUR','10','a1']]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM balance_rules').get()?.n,0);
  assert.ok(db.prepare('SELECT resolved_at FROM alerts WHERE id=?').get('a1')?.resolved_at);
});
