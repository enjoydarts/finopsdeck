import assert from 'node:assert/strict';
import { readFileSync,readdirSync } from 'node:fs';
import { DatabaseSync,type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { ociCostAnalysisRef } from '../../../packages/providers/src/cost-mapping.ts';
import { loadDailyCostEvidence,loadOciCostDetails } from '../src/lib/server/daily-cost-evidence.ts';
import { loadOciCostAnomalies,loadOciCostIncidentAssessment } from '../src/lib/server/oci-cost-anomalies.ts';

const now = new Date('2026-12-02T15:00:00.000Z');
const target = '2026-11-29';
const dayMs = 86_400_000;
const iso = (date: string) => date + 'T00:00:00.000Z';
const next = (date: string) => new Date(Date.parse(date) + dayMs).toISOString();
const oldReceipt = '2026-12-02T01:00:00.000Z';
const latestReceipt = '2026-12-02T10:00:00.000Z';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const directory = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(directory).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,directory),'utf8'));
  }
  const db = {prepare(query: string) { return {
    bind: (...values: SQLInputValue[]) => ({all: () => ({results:sql.prepare(query).all(...values)})})
  }; }} as unknown as D1Database;
  function connect(id = 'one',provider = 'oci') {
    sql.prepare("INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES (?,?,?,'connected','2026-10-01',0)")
      .run(id,provider,id);
  }
  function record(date: string,amount: string,{currency = 'USD',account = 'tenancy-one',receipt = oldReceipt,
    completeness = 'complete',key = date + '/' + currency}: {currency?:string;account?:string;
    receipt?:string;completeness?:string;key?:string} = {}) {
    sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,source_type,mapping_version,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ('one',?,'provider_api','oci/1',?,?,?,?,?,?,'oci.daily_cost','daily','account',?,?)`)
      .run(key,ociCostAnalysisRef,account,currency,iso(date),next(date),amount,completeness,receipt);
  }
  function detail(date: string,id: string,amount: string,{currency = 'USD',receipt = oldReceipt,current = false} = {}) {
    const kind = id.startsWith('service/') ? 'service' : 'resource';
    const table = current ? 'metric_current' : 'observations';
    sql.prepare(`INSERT INTO ${table} (connection_id,metric_id,resource_id,kind,unit,value,currency,source,quality,coverage,completeness,
      period_start,period_end,observed_at) VALUES ('one',?,?,'cost','money',?,?,'api','actual','resource','complete',?,?,?)`)
      .run('oci.daily_' + kind + '_cost',id,amount,currency,iso(date),next(date),receipt);
  }
  function baseline(create: (day:string) => void) {
    for (let offset = 9; offset >= 3; offset--) create(new Date(Date.parse(target) - offset * dayMs).toISOString().slice(0,10));
  }
  return {db,sql,connect,record,detail,baseline,[Symbol.dispose]:()=>sql.close()};
}

test('assesses OCI at a delayed UTC boundary and scores service and resource costs independently', async () => {
  using f = fixture();
  f.connect();
  f.baseline(day => {
    f.record(day,'20');
    f.detail(day,'service/Block%20Storage','2');
    f.detail(day,'resource/volume-one','2');
    f.detail(day,'service/Compute','18');
    f.record(day,'0',{currency:'JPY'});
  });
  f.record(target,'16');
  f.detail(target,'service/Block%20Storage','12');
  f.detail(target,'resource/volume-one','12');
  f.detail(target,'service/Compute','4');
  f.detail(target,'resource/no-baseline','1');
  f.record(target,'3',{currency:'JPY'});
  f.record('2026-11-30','1000');
  const report = await loadOciCostAnomalies(f.db,now);
  assert.equal(report.date,target);
  assert.equal(report.state,'assessed');
  assert.deepEqual(report.series.map(x=>[x.assessment.currency,x.assessment.kind,x.assessment.observed]),[
    ['JPY','new_spend','3'],['USD','normal','16']
  ]);
  const usd = report.series[1]!;
  assert.equal(usd.details.state,'ready');
  assert.deepEqual(usd.details.services.findings.map(x=>[x.label,x.assessment.kind,x.assessment.expected,x.assessment.delta]),
    [['Block Storage','spike','2','10']]);
  assert.equal(usd.details.services.present,2);
  assert.equal(usd.details.services.comparable,2);
  assert.equal(usd.details.resources.present,2);
  assert.equal(usd.details.resources.comparable,1);
  assert.deepEqual(usd.details.resources.findings.map(x=>x.id),['resource/volume-one']);
});

test('later account-only revisions hide stale details and removed currencies stay missing', async () => {
  using f = fixture();
  f.connect();
  f.baseline(day => {
    f.record(day,'1');
    f.detail(day,'service/Compute','1');
    f.record(day,'2',{currency:'EUR'});
  });
  f.record(target,'9');
  f.detail(target,'service/Compute','9');
  f.record(target,'200',{currency:'EUR'});
  f.record(target,'10',{key:'later',receipt:latestReceipt});
  const report = await loadOciCostAnomalies(f.db,now);
  assert.equal(report.series[0]?.assessment.reason,'missing_candidate');
  assert.equal(report.series[0]?.assessment.observed,null);
  assert.equal(report.series[1]?.assessment.kind,'spike');
  assert.equal(report.series[1]?.assessment.observed,'10');
  assert.equal(report.series[1]?.details.state,'unavailable');
  assert.equal(report.series[1]?.details.services.anomalous,0);
});

test('a native-currency rule applies to OCI account, service, resource and scheduled scoring without affecting other currencies', async () => {
  using f = fixture();
  f.connect();
  f.baseline(day => {
    f.record(day,'10');
    f.detail(day,'service/Block','10');
    f.detail(day,'resource/volume','10');
    f.record(day,'0',{currency:'JPY'});
  });
  f.record(target,'19.99');
  f.detail(target,'service/Block','19.99');
  f.detail(target,'resource/volume','19.99');
  f.record(target,'3',{currency:'JPY'});
  f.sql.prepare(`INSERT INTO cost_anomaly_thresholds
    (currency,minimum_absolute_increase,minimum_relative_increase_bps,revision) VALUES (?,?,?,?)`)
    .run('USD','10',0,'fixture-rule');

  const report = await loadOciCostAnomalies(f.db,now);
  assert.deepEqual(report.series.map(({assessment}) => [assessment.currency,assessment.kind,assessment.thresholds]),[
    ['JPY','new_spend',{minimumAbsoluteIncrease:'1',minimumRelativeIncreaseBps:5000}],
    ['USD','normal',{minimumAbsoluteIncrease:'10',minimumRelativeIncreaseBps:0}]
  ]);
  const usd = report.series[1]!;
  assert.equal(usd.details.state,'ready');
  assert.equal(usd.details.services.comparable,1);
  assert.equal(usd.details.resources.comparable,1);
  assert.equal(usd.details.services.anomalous,0);
  assert.equal(usd.details.resources.anomalous,0);
  const scheduled = await loadOciCostIncidentAssessment(f.db,{
    connectionId:'one',date:target,currency:'USD',sourceRecordKey:target + '/USD',observedThrough:oldReceipt
  });
  assert.deepEqual(scheduled,{account:usd.assessment,dimensions:null});
  const save = f.sql.prepare("INSERT INTO oci_cost_detail_receipts VALUES ('one',?,?,?)");
  const snapshot = (day:string,amount:string) => save.run(day+'/USD',oldReceipt,
    JSON.stringify([['service','service/Block',amount],['resource','resource/volume',amount]]));
  f.baseline(day => snapshot(day,'10'));
  snapshot(target,'19.99');
  const stored = await loadOciCostIncidentAssessment(f.db,{
    connectionId:'one',date:target,currency:'USD',sourceRecordKey:target+'/USD',observedThrough:oldReceipt
  });
  assert.deepEqual(stored?.dimensions?.assessments.map(x => x.assessment),[usd.assessment,usd.assessment]);
});

test('a selected OCI connection is evaluated independently and unconfirmed account changes withhold evaluation', async () => {
  using f = fixture();
  assert.equal((await loadOciCostAnomalies(f.db,now)).state,'no_connection');
  f.connect();
  f.connect('two');
  f.connect('other','anthropic');
  f.record(target,'8');
  assert.equal((await loadOciCostAnomalies(f.db,now)).state,'ambiguous_scope');
  assert.equal((await loadOciCostAnomalies(f.db,now,'other')).state,'no_connection');
  assert.equal((await loadOciCostAnomalies(f.db,now,'one')).connection?.id,'one');
  f.record('2026-11-26','10',{account:'tenancy-two'});
  assert.equal((await loadOciCostAnomalies(f.db,now,'one')).state,'ambiguous_scope');
});

test('negative OCI amounts remain adjustments and excess detail preserves the account result', async () => {
  using f = fixture();
  f.connect();
  f.baseline(day => f.record(day,'1'));
  f.record(target,'-0.50');
  let report = await loadOciCostAnomalies(f.db,now);
  assert.equal(report.series[0]?.assessment.reason,'excluded_adjustment');
  assert.equal(report.series[0]?.details.state,'unavailable');
  f.record(target,'10',{key:'replacement',receipt:latestReceipt});
  for (let index = 0; index < 65; index++) f.detail(target,'resource/item-' + index,'1',{receipt:latestReceipt});
  report = await loadOciCostAnomalies(f.db,now);
  assert.equal(report.series[0]?.assessment.kind,'spike');
  assert.equal(report.series[0]?.details.state,'too_many');
  assert.deepEqual(report.series[0]?.details.resources.findings,[]);
});

test('receipts at the publication boundary qualify and earlier receipts cannot supply a candidate', async () => {
  using f = fixture();
  f.connect();
  const boundary = new Date('2026-12-02T00:00:00.000Z');
  f.baseline(day => f.record(day,'2',{receipt:boundary.toISOString()}));
  f.record(target,'30',{receipt:'2026-12-01T23:59:59.999Z'});
  const before = await loadOciCostAnomalies(f.db,boundary);
  assert.equal(before.date,target);
  assert.equal(before.series[0]?.assessment.observed,null);
  f.record(target,'4',{key:'on-boundary',receipt:boundary.toISOString()});
  assert.equal((await loadOciCostAnomalies(f.db,boundary)).series[0]?.assessment.observed,'4');
});

test('a scheduled OCI assessment uses a single exact live receipt and excludes later archive revisions', async () => {
  using f = fixture();
  f.connect();
  f.baseline(day => f.record(day,'2'));
  f.record('2026-11-28','120',{receipt:latestReceipt});
  f.record(target,'14',{receipt:oldReceipt});
  const marker = {connectionId:'one',date:target,currency:'USD',sourceRecordKey:target+'/USD',observedThrough:oldReceipt};
  const result = await loadOciCostIncidentAssessment(f.db,marker);
  assert.equal(result?.account.kind,'spike');
  assert.equal(result?.account.expected,'2');
  assert.equal(result?.account.observed,'14');
  assert.equal(result?.account.baseline.usableDays,7);
  assert.equal(await loadOciCostIncidentAssessment(f.db,{...marker,sourceRecordKey:'different'}),null);
  assert.equal(await loadOciCostIncidentAssessment(f.db,{...marker,observedThrough:latestReceipt}),null);
  assert.equal(await loadOciCostIncidentAssessment(f.db,{...marker,currency:'EUR'}),null);
  f.record('2026-11-27','2',{account:'different-tenancy'});
  assert.equal(await loadOciCostIncidentAssessment(f.db,marker),null);
});

test('an empty OCI receipt removes a superseded baseline date until a newer usable reading exists', async () => {
  using f = fixture();
  f.connect();
  f.baseline(day => f.record(day,'2'));
  f.record(target,'14',{receipt:latestReceipt});
  const marker = {connectionId:'one',date:target,currency:'USD',sourceRecordKey:target+'/USD',observedThrough:latestReceipt};
  assert.equal((await loadOciCostIncidentAssessment(f.db,marker))?.account.kind,'spike');
  f.sql.prepare("INSERT INTO oci_cost_empty_receipts VALUES ('one','2026-11-26',?)").run(latestReceipt);
  const withheld = await loadOciCostIncidentAssessment(f.db,marker);
  assert.equal(withheld?.account.reason,'insufficient_baseline');
  assert.equal(withheld?.account.baseline.usableDays,6);
  const [display] = (await loadOciCostAnomalies(f.db,now)).series;
  assert.equal(display?.assessment.reason,'insufficient_baseline');
  assert.equal(f.sql.prepare("SELECT reported_cost FROM cost_records WHERE source_record_key='2026-11-26/USD'").get()?.reported_cost,'2');
  f.record('2026-11-26','2',{key:'valid-again',receipt:'2026-12-02T14:00:00.000Z'});
  assert.equal((await loadOciCostAnomalies(f.db,now)).series[0]?.assessment.kind,'spike');
  assert.equal((await loadOciCostIncidentAssessment(f.db,marker))?.account.reason,'insufficient_baseline');
});

test('offsetting signed credits leave positive service and resource series independently comparable', async () => {
  using f = fixture();
  f.connect();
  f.baseline(day => {
    f.record(day,'-2');
    f.detail(day,'service/Compute','2');
    f.detail(day,'resource/instance','2');
    f.detail(day,'service/Credits','-4');
  });
  f.record(target,'-5');
  f.detail(target,'service/Compute','12');
  f.detail(target,'resource/instance','12');
  f.detail(target,'service/Credits','-17');
  const [series] = (await loadOciCostAnomalies(f.db,now)).series;
  assert.equal(series?.assessment.reason,'excluded_adjustment');
  assert.equal(series?.details.services.comparable,1);
  assert.deepEqual(series?.details.services.findings.map(x=>[x.id,x.assessment.expected,x.assessment.delta]),
    [['service/Compute','2','10']]);
  assert.deepEqual(series?.details.resources.findings.map(x=>[x.id,x.assessment.kind]),[['resource/instance','spike']]);
});

test('legacy current and archived detail from the exact receipt are merged without double counting', async () => {
  using f = fixture();
  f.connect();
  f.baseline(day => {
    f.record(day,'3');
    f.detail(day,'service/Compute','2');
    f.detail(day,'service/Storage','1');
  });
  f.record(target,'13',{receipt:latestReceipt});
  f.detail(target,'service/Compute','12',{receipt:latestReceipt});
  f.detail(target,'service/Compute','12',{receipt:latestReceipt,current:true});
  f.detail(target,'service/Storage','1',{receipt:latestReceipt,current:true});
  f.detail(target,'service/Stale','800',{receipt:oldReceipt,current:true});
  const [series] = (await loadOciCostAnomalies(f.db,now)).series;
  assert.equal(series?.details.services.present,2);
  assert.equal(series?.details.services.comparable,2);
  assert.deepEqual(series?.details.services.findings.map(x=>x.id),['service/Compute']);
});

test('an exact current mirror does not consume the last available archived detail slot', async () => {
  using f = fixture();
  f.connect();
  f.record(target,'2500',{receipt:latestReceipt});
  for (let index = 0; index < 2500; index++) f.detail(target,'resource/volume-' + index,'1',{receipt:latestReceipt});
  f.detail(target,'resource/volume-0','1',{receipt:latestReceipt,current:true});
  const history = await loadDailyCostEvidence(f.db,{
    provider:'oci',start:target,end:'2026-11-30',observedThrough:now.toISOString()
  });
  const details = await loadOciCostDetails(f.db,'one',history.rows);
  assert.equal(details?.[0]?.length,2500);
});

test('exact saved receipt covers compacted history and an account-only marker differs from a storage limit', async () => {
  using f = fixture();
  f.connect();
  const insert = f.sql.prepare(`INSERT INTO oci_cost_detail_receipts (connection_id,source_record_key,observed_at,details)
    VALUES ('one',?,?,?)`);
  f.baseline(day => {
    f.record(day,'3',{receipt:latestReceipt});
    f.detail(day,'service/Compute','2',{receipt:oldReceipt});
    insert.run(day+'/USD',latestReceipt,JSON.stringify([['service','service/Compute','2']]));
  });
  f.record(target,'13',{receipt:latestReceipt});
  f.detail(target,'service/Compute','888',{receipt:latestReceipt});
  insert.run(target+'/USD',latestReceipt,JSON.stringify([['service','service/Compute','12']]));
  let [series] = (await loadOciCostAnomalies(f.db,now)).series;
  assert.deepEqual(series?.details.services.findings.map(x=>[x.id,x.assessment.observed]),[['service/Compute','12']]);
  const change = f.sql.prepare("UPDATE oci_cost_detail_receipts SET details = ? WHERE source_record_key = ?");
  change.run('[]',target+'/USD');
  [series] = (await loadOciCostAnomalies(f.db,now)).series;
  assert.equal(series?.details.state,'unavailable');
  change.run(null,target+'/USD');
  [series] = (await loadOciCostAnomalies(f.db,now)).series;
  assert.equal(series?.details.state,'too_many');
  assert.equal(series?.assessment.kind,'spike');
});

test('scheduled dimensions use exact durable receipts, keep normal series and prove missing days', async () => {
  using f = fixture();
  f.connect();
  const save = f.sql.prepare("INSERT INTO oci_cost_detail_receipts VALUES ('one',?,?,?)");
  const rows = (value:string) => [['service','service/Block%20Storage',value],['resource','resource/one',value],
    ['service','service/other','2'],['service','service/credit','-1']];
  const proof: Array<[string,string,boolean]> = [];
  f.baseline(day => {
    f.record(day,'-1');
    save.run(day+'/USD',oldReceipt,JSON.stringify(rows('2')));
    proof.push([day+'/USD',oldReceipt,true]);
  });
  for (const day of ['2026-11-27','2026-11-28']) {
    f.record(day,'-1');
    f.detail(day,'resource/one','100');
    if (day.endsWith('27')) save.run(day+'/USD',latestReceipt,JSON.stringify(rows('100')));
    proof.push([day+'/USD',oldReceipt,false]);
  }
  f.record(target,'-2');
  save.run(target+'/USD',oldReceipt,JSON.stringify([...rows('12'),['resource','resource/missing','90']]));
  const marker = {connectionId:'one',date:target,currency:'USD',sourceRecordKey:target+'/USD',observedThrough:oldReceipt};
  const assessed = await loadOciCostIncidentAssessment(f.db,marker);
  assert.equal(assessed?.account.reason,'excluded_adjustment');
  assert.deepEqual(assessed?.dimensions?.receipts,[...proof,[target+'/USD',oldReceipt,true]]);
  assert.deepEqual(assessed?.dimensions?.assessments.map(x => [x.kind,x.label,x.assessment.kind,x.assessment.baseline.usableDays]).sort(),
    [['resource','one','spike',7],['service','Block Storage','spike',7],['service','other','normal',7]]);
  f.sql.prepare('DELETE FROM oci_cost_detail_receipts WHERE source_record_key=?').run(proof[0]![0]);
  assert.equal((await loadOciCostIncidentAssessment(f.db,marker))?.dimensions,null);
});

test('scheduled detail bounds preserve account assessment and require the publication cutoff', async () => {
  using f = fixture();
  f.connect();
  const save = f.sql.prepare("INSERT INTO oci_cost_detail_receipts VALUES ('one',?,?,?)");
  const set = f.sql.prepare('UPDATE oci_cost_detail_receipts SET details=? WHERE source_record_key=?');
  const details = (n:number) => JSON.stringify(Array.from({length:n},(_,i) => ['resource','resource/'+i,'2']));
  const boundary = '2026-12-02T00:00:00.000Z';
  f.baseline(day => {
    f.record(day,'1',{receipt:boundary});
    save.run(day+'/USD',boundary,details(1));
  });
  const marker = {connectionId:'one',date:target,currency:'USD',sourceRecordKey:target+'/USD',observedThrough:boundary};
  f.record(target,'10',{receipt:'2026-12-01T23:59:59.999Z',key:'early'});
  assert.equal(await loadOciCostIncidentAssessment(f.db,{...marker,sourceRecordKey:'early',observedThrough:'2026-12-01T23:59:59.999Z'}),null);
  f.record(target,'10',{receipt:boundary});
  save.run(target+'/USD',boundary,details(64));
  assert.equal((await loadOciCostIncidentAssessment(f.db,marker))?.dimensions?.assessments.length,1);
  for (const detail of [details(65),'[]',null]) {
    set.run(detail,target+'/USD');
    const result = await loadOciCostIncidentAssessment(f.db,marker);
    assert.equal(result?.account.kind,'spike');
    assert.equal(result?.dimensions,null);
  }
  set.run(details(1),target+'/USD');
  set.run(details(2493),'2026-11-20/USD');
  assert.equal((await loadOciCostIncidentAssessment(f.db,marker))?.dimensions?.assessments.length,1);
  set.run(details(2494),'2026-11-20/USD');
  assert.equal((await loadOciCostIncidentAssessment(f.db,marker))?.dimensions,null);
});
