import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

test('email migration archives stale period evidence and keeps native measurements',()=>{
  using db=new DatabaseSync(':memory:');
  const migrate=(name:string)=>db.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  for(const name of ['0001_initial','0014_collection_history','0020_observation_period_identity'])migrate(name);
  db.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES
    ('brevo','brevo','fixture','connected','2026-11-01',0),('resend','resend','fixture','connected','2026-11-01',0)`);
  const observed='2026-11-29T10:00:00.000Z',start='2026-11-01T00:00:00.000Z',end='2026-12-01T00:00:00.000Z';
  for(const table of ['observations','metric_current']){
    const write=db.prepare(`INSERT INTO ${table} (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,
      completeness,observed_at,period_start,period_end,reset_at,reported_date) VALUES
      (?,'account',?,?,?,?, '', 'api','actual','account','complete',?,?,?,?,?)`);
    write.run('brevo','brevo.today_requests','period_total','10','requests',observed,null,null,null,null);
    write.run('brevo','brevo.today_delivered','period_total','9','emails',observed,null,null,null,'2026-11-29');
    write.run('resend','resend.monthly_emails','period_total','1700','emails',observed,start,end,end,null);
    write.run('resend','resend.daily_emails','gauge','0','emails',observed,null,null,null,null);
  }
  migrate('0046_email_report_provenance');
  for(const table of ['observations','metric_current']){
    assert.deepEqual(db.prepare(`SELECT metric_id,kind,value,period_start,period_end,reset_at,reported_date FROM ${table} ORDER BY metric_id`)
      .all().map(Object.values),[
      ['brevo.today_delivered','period_total','9',null,null,null,'2026-11-29'],
      ['resend.daily_emails','gauge','0',null,null,null,null],
      ['resend.monthly_emails','gauge','1700',null,null,end,null]
    ]);
  }
  assert.deepEqual(db.prepare(`SELECT metric_id,value,period_start,period_end FROM unverified_email_windows_0046 ORDER BY metric_id`)
    .all().map(Object.values),[['brevo.today_requests','10',null,null],['resend.monthly_emails','1700',start,end]]);
});

test('communications migration preserves native SendGrid dates and archives unproven Mailtrap scope',()=>{
  using db=new DatabaseSync(':memory:');
  const migrate=(name:string)=>db.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  for(const name of ['0001_initial','0014_collection_history','0020_observation_period_identity'])migrate(name);
  db.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES
    ('sendgrid','sendgrid','fixture','connected','2026-11-01',0),('mailtrap','mailtrap','fixture','connected','2026-11-01',0)`);
  const observed='2026-11-29T10:00:00.000Z',start='2026-11-28T00:00:00.000Z',end='2026-11-29T00:00:00.000Z';
  for(const table of ['observations','metric_current']){
    const write=db.prepare(`INSERT INTO ${table} (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,
      completeness,observed_at,period_start,period_end,reported_date) VALUES
      (?,'account',?,?,?,?, '', 'api','actual','account','complete',?,?,?,?)`);
    write.run('sendgrid','sendgrid.daily_delivered','period_total','0','count',observed,start,end,null);
    write.run('sendgrid','sendgrid.daily_dropped','period_total','2','count',observed,start,end,null);
    write.run('sendgrid','sendgrid.emails_used','period_total','10','emails',observed,null,null,null);
    write.run('mailtrap','mailtrap.daily_delivery_count','period_total','3','emails',observed,start,end,'2026-11-28');
  }
  db.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,
    completeness,observed_at,reported_date) VALUES ('sendgrid','account','sendgrid.daily_delivered','period_total','4','count','',
    'api','actual','account','complete',?,'2026-11-28')`).run(observed);

  migrate('0047_communication_report_provenance');
  for(const table of ['observations','metric_current']){
    assert.deepEqual(db.prepare(`SELECT metric_id,kind,value,period_start,period_end,reported_date FROM ${table} ORDER BY metric_id`)
      .all().map(Object.values),[
      ['sendgrid.daily_delivered','period_total',table==='observations'?'4':'0',null,null,'2026-11-28'],
      ['sendgrid.emails_used','gauge','10',null,null,null]
    ]);
  }
  assert.deepEqual(db.prepare('SELECT metric_id,value,period_start,period_end FROM unverified_communication_reports_0047 ORDER BY metric_id')
    .all().map(Object.values),[
      ['mailtrap.daily_delivery_count','3',start,end],
      ['sendgrid.daily_delivered','0',start,end],
      ['sendgrid.daily_dropped','2',start,end],
      ['sendgrid.emails_used','10',null,null]
    ]);
});
