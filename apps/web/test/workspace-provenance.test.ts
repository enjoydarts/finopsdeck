import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';

test('archives only legacy Bitly unbound scopes and Bannerbear readings with guessed UTC boundaries',()=>{
  using db=new DatabaseSync(':memory:');
  const migrate=(name:string)=>db.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  for(const name of ['0001_initial','0014_collection_history','0020_observation_period_identity'])migrate(name);
  db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('bitly','bitly','test','connected','2026-12-01',0),('banner','bannerbear','test','connected','2026-12-01',0),
    ('pdf','pdfshift','test','connected','2026-12-01',0)`);
  const before='2026-12-01T00:00:00Z',after='2026-12-01T01:00:00Z';
  for(const table of ['observations','metric_current']){
    const insert=db.prepare(`INSERT INTO ${table} (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,
      observed_at,period_start,period_end) VALUES (?,?,?,'gauge',?,'count','',?,'actual','account','complete',?,?,?)`);
    insert.run('bitly','account','bitly.daily_links','5','api',before,'2026-11-30T00:00:00Z',before);
    insert.run('bitly','plan/local','bitly.plan_limit','6','api',before,null,null);
    insert.run('bitly','organization/O001','bitly.daily_links','9','api',after,'2026-11-30T00:00:00Z',before);
    insert.run('bitly','plan/fixture','bitly.plan_count','8','fixture',before,null,null);
    insert.run('banner','account','bannerbear.credit_limit','10','api',before,before,'2027-01-01T00:00:00Z');
    insert.run('banner','account','bannerbear.used_credits','0','api',after,null,null);
    insert.run('pdf','account','pdfshift.used_credits','7','api',before,null,null);
  }
  migrate('0049_workspace_observation_provenance');
  for(const table of ['observations','metric_current']){
    assert.deepEqual(db.prepare(`SELECT value FROM ${table} ORDER BY CAST(value AS INTEGER)`).all().map(row=>row.value),['0','7','8','9']);
  }
  assert.deepEqual(db.prepare(`SELECT value FROM unverified_workspace_observations_0049 ORDER BY CAST(value AS INTEGER)`)
    .all().map(row=>row.value),['5','6','10']);
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM unverified_workspace_observations_0049').get()?.total,3);
});
