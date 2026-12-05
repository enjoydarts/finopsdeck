import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
const migration = '0131_aimlapi_model_anomaly_tracking.sql';
const metric = 'aimlapi.daily_reported_model_cost';
const payer = 'a'.repeat(64);
const otherPayer = 'b'.repeat(64);
const date = '2026-12-01';
const receipt = '2026-12-02T00:01:00.000Z';
const assessment = JSON.stringify({kind:'spike',expected:'1',observed:'5'});
const modelId = 'model/vendor%2Fchat%40stable%3Av1%2B2';
const modelLabel = 'vendor/chat@stable:v1+2';

function baseline() {
  const db = new DatabaseSync(':memory:');
  db.limits.exprDepth=100;
  db.exec('PRAGMA foreign_keys=ON');
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql') && name<migration).sort()) {
    db.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  db.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES
    ('one','aimlapi','One','connected','2026-12-01',0), ('two','aimlapi','Two','connected','2026-12-01',0);
    INSERT INTO admin VALUES (1,'hash','https://fixture.example','en','UTC','USD','2026-12-01');
    INSERT INTO notification_channels(kind,revision,encrypted,enabled) VALUES ('slack','rev','fixture',1);
    UPDATE cost_anomaly_notification_settings SET enabled=1,aimlapi_connection_id='one' WHERE id=1;`);
  return db;
}

function upgrade(db:DatabaseSync) {
  db.exec(readFileSync(new URL(migration,migrations),'utf8'));
}

function account(db:DatabaseSync,id:string,connection='one') {
  db.prepare(`INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,
    opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key,aimlapi_opening_evidence)
    VALUES (?,?,?,'USD',?,?,?,'1',?,?, '[]')`).run(id,connection,metric,date,receipt,assessment,date,payer);
}

function model(db:DatabaseSync,id:string,key=payer,connection='one',evidence='[]',resource=modelId,label=modelLabel) {
  db.prepare(`INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,
    opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key,aimlapi_model_id,aimlapi_model_label,
    aimlapi_model_last_day,aimlapi_model_last_receipt_at,aimlapi_model_last_connection_id,aimlapi_model_generation,
    aimlapi_model_opening_evidence) VALUES (?,?,?,'USD',?,?,?,'1',?,?,?,?,?,?,?,0,?)`)
    .run(id,connection,metric+'/'+key+'/'+resource,date,receipt,assessment,date,key,resource,label,date,receipt,connection,evidence);
}

function queued(db:DatabaseSync) {
  return db.prepare('SELECT anomaly_incident_id,state FROM notification_outbox ORDER BY anomaly_incident_id')
    .all().map(row=>[row.anomaly_incident_id,row.state]);
}

test('upgrades existing account rows and preserves their notification behavior and public shape',()=>{
  using db = baseline();
  account(db,'legacy');
  const view = db.prepare('SELECT * FROM account_cost_anomaly_incident_items ORDER BY id').all();
  upgrade(db);
  assert.deepEqual(db.prepare('SELECT * FROM account_cost_anomaly_incident_items ORDER BY id').all(),view);
  assert.equal(db.prepare('SELECT aimlapi_model_connection_id AS choice FROM cost_anomaly_notification_settings').get()?.choice,null);
  assert.deepEqual(queued(db),[['legacy','pending']]);
  db.exec("UPDATE cost_anomaly_incidents SET healthy_days=2,resolved_day='2026-12-03',resolved_at='2026-12-03' WHERE id='legacy'");
  db.exec("UPDATE cost_anomaly_notification_settings SET aimlapi_connection_id='two'");
  account(db,'selected','two');
  assert.deepEqual(queued(db),[['selected','pending']]);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('isolates episodes by payer, preserves immutable model evidence and exposes only the public resource',()=>{
  using db = baseline();
  upgrade(db);
  model(db,'first');
  assert.throws(()=>model(db,'duplicate',payer,'two'),/UNIQUE constraint/);
  model(db,'another',otherPayer);
  assert.throws(()=>model(db,'bad-payer','G'.repeat(64)),/constraint/i);
  const publicRow=db.prepare('SELECT * FROM account_cost_anomaly_incident_items WHERE id=?').get('first')!;
  assert.deepEqual([publicRow.metric_id,publicRow.scope_kind,publicRow.resource_id,publicRow.resource_label],
    [metric,'resource',modelId,modelLabel]);
  assert.ok(!JSON.stringify(publicRow).includes(payer));
  assert.deepEqual(queued(db),[]);
  for (const field of ['aimlapi_model_id','aimlapi_model_label','aimlapi_model_opening_evidence']) {
    assert.throws(()=>db.prepare('UPDATE cost_anomaly_incidents SET '+field+'=NULL WHERE id=?').run('first'),/immutable/);
  }
  assert.throws(()=>model(db,'oversize','c'.repeat(64),'one',JSON.stringify(['界'.repeat(5500)])),/constraint/i);
  assert.throws(()=>model(db,'object','c'.repeat(64),'one','{}'),/constraint/i);
  assert.throws(()=>model(db,'invalid-json','c'.repeat(64),'one','['));
  for (const [id,label] of [['model/vendor%2fchat','vendor/chat'],['model/chat','vendor/chat'],
    ['model/sk-supersecret','sk-supersecret'],['model/a%2F%2Fb','a//b'],['model/chat%0A','chat\n']]) {
    assert.throws(()=>model(db,'invalid','c'.repeat(64),'one','[]',id,label),/constraint/i);
  }
  model(db,'boundary','c'.repeat(64),'one',JSON.stringify(['x'.repeat(16380)]));
  const insertWatermark=db.prepare('INSERT INTO aimlapi_model_anomaly_assessed_days(billing_account_key,last_assessed_day,last_assessed_token) VALUES (?,?,?)');
  const token='1a'.repeat(16);
  insertWatermark.run(payer,date,token);
  assert.throws(()=>insertWatermark.run(payer,date,token),/UNIQUE/);
  for (const invalid of [null,'1'.repeat(31),'1'.repeat(33),'G'.repeat(32),'A'.repeat(32)]) {
    assert.throws(()=>insertWatermark.run(otherPayer,date,invalid),/constraint/i);
  }
});

test('changing the model selection cancels pending model deliveries and preserves account and delivered notices',()=>{
  using db = baseline();
  upgrade(db);
  db.exec("UPDATE cost_anomaly_notification_settings SET aimlapi_model_connection_id='one'");
  account(db,'account');
  model(db,'unsent'); model(db,'sent',otherPayer);
  const queue=db.prepare(`INSERT INTO notification_outbox(channel,anomaly_incident_id,locale,time_zone,due_at,state)
    VALUES ('slack',?,'en','UTC',0,?)`);
  queue.run('unsent','pending'); queue.run('sent','sent');
  db.exec("UPDATE notification_outbox SET lease_token='lease' WHERE anomaly_incident_id='unsent'");
  db.exec('UPDATE cost_anomaly_notification_settings SET aimlapi_model_connection_id=NULL');
  assert.deepEqual(queued(db),[['account','pending'],['sent','sent']]);
  db.exec("UPDATE cost_anomaly_notification_settings SET aimlapi_model_connection_id='one'");
  queue.run('unsent','pending');
  db.exec("UPDATE cost_anomaly_notification_settings SET aimlapi_connection_id='two'");
  const choice=()=>db.prepare('SELECT aimlapi_model_connection_id AS id FROM cost_anomaly_notification_settings').get()?.id;
  assert.equal(choice(),null);
  assert.deepEqual(queued(db),[['sent','sent']]);
  db.exec("UPDATE cost_anomaly_notification_settings SET aimlapi_model_connection_id='one'");
  assert.equal(choice(),null);
  db.exec("UPDATE cost_anomaly_notification_settings SET aimlapi_model_connection_id='two'");
  db.exec("DELETE FROM connections WHERE id='two'");
  assert.equal(choice(),null);
});
