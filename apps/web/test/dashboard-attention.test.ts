import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { pacificDay } from '../../../packages/plugin-sdk/src/time.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { vercelBilledMetric, vercelChargeDocs } from '../src/lib/server/vercel-billing-coverage.ts';
import { linkContractCharge, listEligibleCharges } from '../src/lib/server/contracts.ts';
import { loadDashboardAttention } from '../src/lib/server/dashboard-attention.ts';
import { connections, type Connection } from '../src/lib/server/data.ts';
import { quotaWindowWrites, type QuotaWindowView } from '../src/lib/server/quota-windows.ts';
import type { DashboardFilterState } from '../src/lib/dashboard-filters.ts';
import { loadOverviewScopedAttention, requestScopedQuotaReader } from '../src/lib/server/overview-scoped-attention.ts';
import { loadOverviewScopedResourceOutlook } from '../src/lib/server/overview-scoped-resource-outlook.ts';
import { loadMoonshotCostAnomalies } from '../src/lib/server/moonshot-cost-anomalies.ts';

const now = new Date('2026-01-28T12:00:00.000Z');
const observedAt = '2026-01-28T11:00:00.000Z';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const migration of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(migration, migrations), 'utf8'));
  }
  sqlite.limits.exprDepth = 100;
  const reads: string[] = [];
  function prepare(query: string, args: SQLInputValue[] = []) {
    const statement = sqlite.prepare(query);
    return {
      bind: (...values: SQLInputValue[]) => prepare(query, values),
      all: () => { reads.push(query); return {results:statement.all(...args)}; },
      first: () => { reads.push(query); return statement.get(...args) ?? null; },
      run: () => ({meta: statement.run(...args)})
    };
  }
  const db = {prepare} as unknown as D1Database;
  function connect(id: string, options: Partial<Omit<Connection, 'id'>> = {}) {
    const {providerId = 'anthropic', label = id, status = 'connected', createdAt = '2026-01-01T00:00:00.000Z',
      lastCollectedAt = observedAt, lastError = null} = options;
    sqlite.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,last_collected_at,last_error,due_at)
      VALUES (?,?,?,?,?,?,?,0)`).run(id,providerId,label,status,createdAt,lastCollectedAt,lastError);
  }
  const load = async (extra: {now?:Date; windows?: QuotaWindowView[]; expanded?: boolean; connections?: Connection[]} = {}) =>
    loadDashboardAttention(db,{now,windows:[],connections:await connections(db),...extra});
  return {sqlite,db,connect,load,reads,[Symbol.dispose]: () => sqlite.close()};
}

test('collection freshness uses two snapshot intervals and suppresses conflicting or private evidence', async () => {
  using f = fixture();
  const cutoff = '2026-01-28T10:00:00.000Z';
  f.connect('broken', {lastCollectedAt:cutoff,lastError:'unauthorized'});
  f.connect('private', {lastCollectedAt:cutoff,lastError:'provider body with a private token'});
  f.connect('stale', {lastCollectedAt:cutoff});
  f.connect('legacy-stale', {lastCollectedAt:cutoff,createdAt:'2026-01-01'});
  f.connect('legacy-missing', {lastCollectedAt:null,createdAt:'2026-01-01'});
  f.connect('missing', {lastCollectedAt:null,status:'pending',createdAt:cutoff});
  f.connect('fresh', {lastCollectedAt:'2026-01-28T10:00:00.001Z'});
  f.connect('new', {lastCollectedAt:null,createdAt:'2026-01-28T10:00:00.001Z'});
  f.connect('future', {lastCollectedAt:'2026-01-28T12:00:00.001Z'});
  f.connect('future-creation', {lastCollectedAt:null,createdAt:'2026-01-28T12:00:00.001Z'});
  f.connect('malformed', {lastCollectedAt:'2026-01-03T10:00:00.000Z',createdAt:'2026-01-04T00:00:00.000Z'});
  f.connect('bad-date', {lastCollectedAt:'2025-02-30T00:00:00.000Z'});
  f.connect('unknown', {providerId:'unregistered',lastCollectedAt:cutoff});
  f.connect('paused', {status:'paused',lastCollectedAt:cutoff,lastError:'timeout'});
  f.connect('fixture', {providerId:'fixture',lastCollectedAt:cutoff,lastError:'timeout'});

  const {items,more} = await f.load();
  assert.equal(more,false);
  assert.deepEqual(items.map(({category,label,severity}) => [category,label,severity]),[
    ['collection','broken','critical'],['collection','private','critical'],
    ['stale','legacy-stale','warning'],['stale','stale','warning'],['no_data','missing','warning']
  ]);
  assert.equal(items[0]?.href,'/connections/broken#collection-state-title');
  assert.equal(items[0]?.errorCode,'unauthorized');
  assert.equal(items[2]?.at,cutoff);
  assert.equal(items[4]?.at,cutoff);
  assert.doesNotMatch(JSON.stringify(items),/private token/);
});

const budgetId = '10000000-0000-4000-8000-000000000001';
const balanceId = '10000000-0000-4000-8000-000000000002';

test('Kimi balance Attention keeps an open episode through a transient failure but hides it after a payer switch', async () => {
  using f = fixture();
  f.connect('kimi',{providerId:'moonshot',status:'partial',lastError:'timeout'});
  const payer = 'a'.repeat(64);
  f.sqlite.prepare(`INSERT INTO moonshot_forecast_payers(connection_id,billing_account_key,currency,observed_at)
    VALUES ('kimi',?,'CNY',?)`).run(payer,observedAt);
  f.sqlite.prepare(`INSERT INTO moonshot_wallet_receipts(connection_id,generation,billing_account_key,currency,observed_at,latest_bill_day)
    SELECT id,generation,?,'CNY',?,'2026-01-27' FROM connections WHERE id='kimi'`).run(payer,observedAt);
  f.sqlite.prepare("INSERT INTO alerts (id,connection_id,kind,created_at) VALUES (?,'kimi','low_balance',?)").run(balanceId,observedAt);
  f.sqlite.prepare(`INSERT INTO balance_alert_details (alert_id,resource_id,metric_id,currency,amount,threshold)
    VALUES (?,'account','moonshot.admin_available_balance','CNY','1','10')`).run(balanceId);

  const active = async () => (await f.load()).items.filter(item=>item.category==='balance').map(item=>item.id);
  assert.deepEqual(await active(),['balance:'+balanceId]);
  f.sqlite.prepare(`UPDATE moonshot_forecast_payers SET billing_account_key=?,observed_at=? WHERE connection_id='kimi'`)
    .run('b'.repeat(64),'2026-01-28T11:30:00.000Z');
  assert.deepEqual(await active(),[]);
  assert.equal(f.sqlite.prepare('SELECT resolved_at FROM alerts WHERE id=?').get(balanceId)?.resolved_at,null);
});

function insertBudget(sqlite: DatabaseSync, id: string, connectionId: string, options: {
  createdAt?: string; resolvedAt?: string | null; kind?: string;
} = {}) {
  const {createdAt = observedAt, resolvedAt = null, kind = 'budget_threshold'} = options;
  sqlite.prepare(`INSERT INTO threshold_alerts (id,connection_id,kind,resource_id,metric_id,currency,unit,amount,limit_value,
    threshold,period_start,period_end,created_at,resolved_at) VALUES (?,?,?,?,'anthropic.daily_cost','USD','money',
      '9007199254740993.12345678','850000','850000','2026-01-01','2026-02-01',?,?)`)
    .run(id,connectionId,kind,id,createdAt,resolvedAt);
}

test('verified Cloudflare budget attention survives newer alerts with missing evidence',async () => {
  using f = fixture();
  const start = '2026-01-01T00:00:00.000Z';
  const end = '2026-02-01T00:00:00.000Z';
  const metric = 'cloudflare.daily_billed_usage_cost';
  const payer = 'b'.repeat(64);
  f.connect('cf',{providerId:'cloudflare'});
  const rule = f.sqlite.prepare(`INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES ('cf','account',?,?,'account','daily','10',0,'fixture')`);
  const alert = f.sqlite.prepare(`INSERT INTO threshold_alerts
    (id,connection_id,kind,resource_id,metric_id,currency,unit,amount,limit_value,threshold,period_start,period_end,created_at)
    VALUES (?,'cf','budget_threshold','account',?,?,'money','99','10','10',?,?,?)`);
  for (const currency of ['USD','EUR','JPY','CAD','NZD','AUD','KRW','INR','CNY','GBP']) {
    rule.run(metric,currency);
    alert.run(currency,metric,currency,start,end,currency === 'USD' ? '2026-01-27T10:00:00.000Z' : observedAt);
  }
  const receipt = f.sqlite.prepare(`INSERT INTO cloudflare_daily_billing_receipts
    (connection_id,charge_date,observed_at,billing_account_key,charges) VALUES ('cf',?,?,?,?)`);
  for (let day=1;day<=27;day++) {
    const date = '2026-01-'+String(day).padStart(2,'0');
    receipt.run(date,observedAt,payer,JSON.stringify([['USD',metric,day === 27 ? '11.125' : '0',start,false]]));
  }
  const {items,more} = await f.load();
  assert.equal(more,false);
  assert.deepEqual(items.map(({id,amount}) => [id,amount]),[['budget:USD',{value:'11.125',currency:'USD',unit:'money'}]]);
});

test('open alerts keep saved monetary evidence and are scoped to the eligible supplied connections', async () => {
  using f = fixture();
  for (const id of ['eligible','old-balance','resolved','outside']) f.connect(id,{createdAt:'2026-01-01'});
  f.connect('paused',{status:'paused'});
  f.connect('fixture',{providerId:'fixture'});
  insertBudget(f.sqlite,budgetId,'eligible');
  insertBudget(f.sqlite,'future','eligible',{createdAt:'2026-02-01T00:00:00.000Z'});
  insertBudget(f.sqlite,'resolved','eligible',{resolvedAt:observedAt});
  insertBudget(f.sqlite,'out-of-scope','outside');
  insertBudget(f.sqlite,'paused','paused');
  insertBudget(f.sqlite,'fixture','fixture');
  insertBudget(f.sqlite,'quota-event','eligible',{kind:'quota_threshold'});
  const alert = f.sqlite.prepare("INSERT INTO alerts (id,connection_id,kind,created_at,resolved_at) VALUES (?,?,'low_balance',?,?)");
  alert.run(balanceId,'eligible',observedAt,null);
  alert.run('legacy','old-balance',observedAt,null);
  alert.run('closed','resolved',observedAt,observedAt);
  alert.run('outside','outside',observedAt,null);
  f.sqlite.prepare(`INSERT INTO balance_alert_details (alert_id,resource_id,metric_id,currency,amount,threshold)
    VALUES (?,'private internal resource ID','anthropic.credit_balance','EUR','0','10.25')`).run(balanceId);

  const {items} = await f.load({connections:(await connections(f.db)).filter(row => row.id !== 'outside')});
  assert.deepEqual(items.map(({category,label,severity}) => [category,label,severity]),[
    ['budget','eligible','critical'],['balance','eligible','warning'],['balance','old-balance','warning']
  ]);
  assert.equal(items[0]?.href,`/alerts?alert=${budgetId}#alert-${budgetId}`);
  assert.deepEqual(items[0]?.amount,{value:'9007199254740993.12345678',currency:'USD',unit:'money'});
  assert.deepEqual(items[0]?.limit,{value:'850000',currency:'USD',unit:'money'});
  assert.equal(items[1]?.href,`/alerts?alert=${balanceId}#alert-${balanceId}`);
  assert.deepEqual(items[1]?.amount,{value:'0',currency:'EUR',unit:'money'});
  assert.deepEqual(items[1]?.limit,{value:'10.25',currency:'EUR',unit:'money'});
  assert.equal(items[2]?.amount,undefined);
  assert.doesNotMatch(JSON.stringify(items),/private internal resource ID/);
});

test('anomalies retain independent OCI account and latest dimension evidence without flooding one connection', async () => {
  using f = fixture();
  f.connect('anthropic');
  f.connect('oci',{providerId:'oci'});
  f.connect('outside',{providerId:'oci'});
  f.connect('paused',{providerId:'oci',status:'paused'});
  f.connect('wrong-provider',{providerId:'cloudflare'});
  const opening = JSON.stringify({kind:'spike',expected:'8.75',observed:'90.0123456789',private:'raw response'});
  const account = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,
      billing_account_key,acknowledged_at,healthy_days,resolved_day,resolved_at)
    VALUES (?,?,?,?,'2026-01-24',?,?,'8.75','2026-01-24',?,?,?, ?,?)`);
  account.run('account-anthropic','anthropic','anthropic.daily_cost','USD',observedAt,opening,null,null,0,null,null);
  account.run('acknowledged','anthropic','anthropic.daily_cost','EUR',observedAt,opening,null,observedAt,0,null,null);
  account.run('recovered','anthropic','anthropic.daily_cost','GBP',observedAt,opening,null,null,2,'2026-01-27',observedAt);
  account.run('account-oci','oci','oci.daily_cost','GBP',observedAt,opening,'oci-tenant',null,0,null,null);
  account.run('on-pause','paused','oci.daily_cost','GBP',observedAt,opening,'other-tenant',null,0,null,null);
  account.run('unsupported','wrong-provider','oci.daily_cost','GBP',observedAt,opening,'wrong-tenant',null,0,null,null);

  const dimension = f.sqlite.prepare(`INSERT INTO oci_cost_dimension_incidents
    (id,connection_id,billing_account_key,currency,scope_kind,resource_id,resource_label,source_record_key,receipt_observed_at,
      opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,last_assessed_day,last_assessed_connection_id,
      last_assessed_generation,acknowledged_at)
    VALUES (?,?,?,'JPY','service',?,?, 'private-source-key',?,'2026-01-25',?,?,'8.75','2026-01-25','2026-01-25',?,0,?)`);
  dimension.run('dimension-older','oci','oci-tenant','service/older','Older service',observedAt,
    '2026-01-28T08:00:00.000Z',opening,'oci',null);
  dimension.run('dimension-latest','oci','oci-tenant','service/latest','Latest service',observedAt,
    '2026-01-28T10:00:00.000Z',opening,'oci',null);
  dimension.run('dimension-ack','oci','oci-tenant','service/acknowledged','Acknowledged service',observedAt,
    observedAt,opening,'oci',observedAt);
  dimension.run('dimension-future','oci','oci-tenant','service/future','Future service',observedAt,
    '2026-01-29T10:00:00.000Z',opening,'oci',null);
  dimension.run('dimension-outside','outside','oci-outside','service/outside','Outside service',observedAt,
    observedAt,opening,'outside',null);

  const {items,more} = await f.load({connections:(await connections(f.db)).filter(row => row.id !== 'outside')});
  assert.equal(more,false);
  assert.deepEqual(items.map(({href}) => href),[
    '/costs?incident=account-anthropic#cost-anomaly-account-anthropic',
    '/costs?incident=account-oci#cost-anomaly-account-oci',
    '/costs?incident=dimension-latest#cost-anomaly-dimension-latest'
  ]);
  const detailed = items.at(-1);
  assert.equal(detailed?.detailLabel,'Latest service');
  assert.equal(detailed?.metricId,'oci.daily_service_cost');
  assert.equal(detailed?.at,'2026-01-25');
  assert.equal(detailed?.atKind,'date');
  assert.deepEqual(detailed?.amount,{value:'90.0123456789',currency:'JPY',unit:'money'});
  assert.deepEqual(detailed?.limit,{value:'8.75',currency:'JPY',unit:'money'});
  assert.doesNotMatch(JSON.stringify(items),/raw response|private-source-key|oci-tenant/);
});

test('Overview links the selected OpenAI incident to its original cost review date', async () => {
  using f = fixture();
  const first = '10000000-0000-4000-8000-000000000003';
  const second = '10000000-0000-4000-8000-000000000004';
  for (const id of [first,second]) f.connect(id,{providerId:'openai'});
  f.sqlite.prepare('UPDATE cost_anomaly_notification_settings SET openai_connection_id=? WHERE id=1').run(first);
  const put = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,
    opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day)
    VALUES (?,?,'openai.daily_cost','EUR','2026-01-26',?,?,'8.75','2026-01-26')`);
  const opening = JSON.stringify({kind:'spike',expected:'8.75',observed:'90.0123456789'});
  put.run('monitored',first,observedAt,opening);
  put.run('other',second,observedAt,opening);
  const visible = (await f.load()).items.filter(item=>item.category==='anomaly');
  assert.deepEqual(visible.map(({href,amount})=>({href,amount})),[{
    href:'/costs/openai-review?connectionId='+first+'&date=2026-01-26#openai-cost-anomaly-title',
    amount:{value:'90.0123456789',currency:'EUR',unit:'money'}
  }]);
  f.sqlite.exec('UPDATE cost_anomaly_notification_settings SET openai_connection_id=NULL WHERE id=1');
  assert.equal((await f.load()).items.filter(item=>item.category==='anomaly').length,0);
});

test('Overview links only the selected active Vercel incident to its Pacific billing evidence and incident row', async () => {
  using f = fixture();
  const selected = '10000000-0000-4000-8000-000000000010';
  const other = '10000000-0000-4000-8000-000000000011';
  const incidentId = '10000000-0000-4000-8000-000000000012';
  for (const id of [selected,other]) f.connect(id,{providerId:'vercel'});
  f.sqlite.prepare('UPDATE cost_anomaly_notification_settings SET vercel_connection_id=? WHERE id=1').run(selected);
  const put = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day)
    VALUES (?,?,'vercel.daily_billed_cost','USD','2026-01-26',?,?,'8.75','2026-01-26')`);
  const opening = JSON.stringify({kind:'spike',expected:'8.75',observed:'90.01'});
  put.run(incidentId,selected,observedAt,opening);
  put.run('unselected-vercel',other,observedAt,opening);
  const anomalies = async () => (await f.load()).items.filter(({category}) => category === 'anomaly');
  assert.deepEqual(await anomalies(),[{
    id:'anomaly:' + incidentId,category:'anomaly',severity:'warning',label:selected,providerId:'vercel',
    href:'/costs?vercelAnomaly=1&vercelConnection=' + selected + '&vercelDate=2026-01-26#vercel-cost-anomaly-title',
    incidentHref:'/costs?incident=' + incidentId + '#cost-anomaly-' + incidentId,
    at:'2026-01-26',atKind:'date',metricId:'vercel.daily_billed_cost',
    amount:{value:'90.01',currency:'USD',unit:'money'},limit:{value:'8.75',currency:'USD',unit:'money'}
  }]);

  f.sqlite.prepare("UPDATE connections SET status='paused' WHERE id=?").run(selected);
  assert.deepEqual(await anomalies(),[]);
  f.sqlite.prepare("UPDATE connections SET status='connected' WHERE id=?").run(selected);
  f.sqlite.prepare('UPDATE cost_anomaly_incidents SET acknowledged_at=? WHERE id=?').run(observedAt,incidentId);
  assert.deepEqual(await anomalies(),[]);
});

test('Overview follows a verified Vercel payer across credentials and retains the opening links', async () => {
  using f = fixture();
  const original = '10000000-0000-4000-8000-000000000013';
  const replacement = '10000000-0000-4000-8000-000000000014';
  const incidentId = '10000000-0000-4000-8000-000000000015';
  const payer = 'a'.repeat(64);
  f.connect(original,{providerId:'vercel',label:'Original connection',status:'paused'});
  f.connect(replacement,{providerId:'vercel',label:'Replacement connection'});
  f.sqlite.prepare('UPDATE connections SET generation=1 WHERE id=?').run(replacement);
  f.sqlite.prepare('UPDATE cost_anomaly_notification_settings SET vercel_connection_id=? WHERE id=1').run(replacement);
  const put = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key)
    VALUES (?,?,'vercel.daily_billed_cost','USD',?,?,?,'8.75',?,?)`);
  const assessment = JSON.stringify({kind:'spike',expected:'8.75',observed:'90.01'});
  put.run(incidentId,original,'2026-01-26','2026-01-27T10:00:00.000Z',assessment,'2026-01-26',payer);
  put.run('unrelated-payer',replacement,'2026-01-27',observedAt,assessment,'2026-01-27','b'.repeat(64));
  f.sqlite.prepare(`INSERT INTO cost_anomaly_progress
    (connection_id,metric_id,currency,last_assessed_day,last_assessed_generation,last_assessed_billing_account_key)
    VALUES (?,'vercel.daily_billed_cost','USD','2026-01-27',0,?)`).run(replacement,payer);
  const anomalies = async () => (await f.load()).items.filter(({category}) => category === 'anomaly');
  assert.deepEqual(await anomalies(),[],'a stale assessment cannot prove which payer is currently monitored');

  f.sqlite.prepare('UPDATE cost_anomaly_progress SET last_assessed_generation=1 WHERE connection_id=?').run(replacement);
  assert.deepEqual((await anomalies()).map(({id,label,href,incidentHref}) => [id,label,href,incidentHref]),[[
    'anomaly:' + incidentId,'Original connection',
    '/costs?vercelAnomaly=1&vercelConnection=' + original + '&vercelDate=2026-01-26#vercel-cost-anomaly-title',
    '/costs?incident=' + incidentId + '#cost-anomaly-' + incidentId
  ]]);

  f.sqlite.prepare('UPDATE cost_anomaly_incidents SET acknowledged_at=? WHERE id=?').run(observedAt,incidentId);
  assert.deepEqual(await anomalies(),[],'an unrelated payer cannot take the acknowledged incident’s place');
});

test('OpenRouter account anomalies link to saved Activity evidence for the opening day', async () => {
  using f = fixture();
  f.connect('router',{providerId:'openrouter'});
  const insert = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day)
    VALUES (?,'router',?,'USD','2026-01-24',?,
      '{"kind":"spike","expected":"1","observed":"3.000000000000000001"}','1','2026-01-26')`);
  insert.run('usage','openrouter.daily_inference_cost',observedAt);
  insert.run('wrong-metric','openrouter.daily_cost',observedAt);
  const {items} = await f.load();
  assert.equal(items.length,1);
  assert.equal(items[0]?.id,'anomaly:usage');
  assert.equal(items[0]?.href,'/costs?openrouterAnomaly=1&openrouterConnection=router&openrouterDate=2026-01-24#openrouter-cost-anomaly-title');
  assert.deepEqual(items[0]?.amount,{value:'3.000000000000000001',currency:'USD',unit:'money'});
  f.sqlite.prepare('UPDATE cost_anomaly_incidents SET acknowledged_at=? WHERE id=?').run(observedAt,'usage');
  assert.deepEqual((await f.load()).items,[]);
});

test('Moonshot account anomalies link to reported charges for the opening day', async () => {
  using f = fixture();
  f.connect('moon',{providerId:'moonshot'});
  const insert = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,
      billing_account_key) VALUES (?,'moon',?,'CNY','2026-01-24',?,
      '{"kind":"spike","expected":"1","observed":"3.000000000000000001"}','1','2026-01-26','payer')`);
  insert.run('usage','moonshot.daily_billed_fee',observedAt);
  insert.run('wrong-metric','moonshot.daily_cost',observedAt);
  const {items} = await f.load();
  assert.deepEqual(items,[{
    id:'anomaly:usage',category:'anomaly',severity:'warning',label:'moon',providerId:'moonshot',
    href:'/costs?moonshotAnomaly=1&moonshotConnection=moon&moonshotDate=2026-01-24#moonshot-cost-anomaly-title',
    at:'2026-01-24',atKind:'date',metricId:'moonshot.daily_billed_fee',
    amount:{value:'3.000000000000000001',currency:'CNY',unit:'money'},limit:{value:'1',currency:'CNY',unit:'money'}
  }]);
  f.sqlite.prepare('UPDATE cost_anomaly_incidents SET acknowledged_at=? WHERE id=?').run(observedAt,'usage');
  assert.deepEqual((await f.load()).items,[]);
});

test('GitHub personal metered incidents link to the opening UTC day after later anomalies', async () => {
  using f = fixture();
  const id = '225a0000-0000-4000-8000-000000000001';
  f.connect(id,{providerId:'github'});
  const insert = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key)
    VALUES (?,?,?,'USD','2026-01-24',?,'{"kind":"spike","expected":"1","observed":"3"}','1','2026-01-26','payer')`);
  insert.run('personal',id,'github.daily_metered_cost',observedAt);
  insert.run('ai',id,'github.daily_ai_credit_cost',observedAt);
  const {items} = await f.load();
  assert.deepEqual(items,[{
    id:'anomaly:personal',category:'anomaly',severity:'warning',label:id,providerId:'github',
    href:'/costs?githubAnomaly=1&githubConnection=225a0000-0000-4000-8000-000000000001&githubDate=2026-01-24#github-cost-anomaly-title',
    at:'2026-01-24',atKind:'date',metricId:'github.daily_metered_cost',
    amount:{value:'3',currency:'USD',unit:'money'},limit:{value:'1',currency:'USD',unit:'money'}
  }]);
  f.sqlite.prepare('UPDATE cost_anomaly_incidents SET acknowledged_at=? WHERE id=?').run(observedAt,'personal');
  assert.deepEqual((await f.load()).items,[]);
});

test('Cloudflare account anomalies link only open unacknowledged incidents of eligible connections', async () => {
  using f = fixture();
  f.connect('cloudflare',{providerId:'cloudflare'});
  f.connect('outside',{providerId:'cloudflare'});
  f.connect('paused',{providerId:'cloudflare',status:'paused'});
  f.connect('wrong-provider');
  const account = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,
      billing_account_key,acknowledged_at,healthy_days,resolved_day,resolved_at)
    VALUES (?,?,'cloudflare.daily_billed_usage_cost',?,'2026-01-24',?,
      '{"kind":"spike","expected":"8.75","observed":"90.0123456789"}','8.75','2026-01-24',?,?,?,?,?)`);
  account.run('account cloudflare','cloudflare','USD',observedAt,'private-payer',null,0,null,null);
  account.run('acknowledged','cloudflare','EUR',observedAt,'private-payer',observedAt,0,null,null);
  account.run('recovered','cloudflare','GBP',observedAt,'private-payer',null,2,'2026-01-27',observedAt);
  account.run('future','cloudflare','JPY','2026-01-29T00:00:00.000Z','private-payer',null,0,null,null);
  account.run('outside','outside','USD',observedAt,'outside-payer',null,0,null,null);
  account.run('paused','paused','USD',observedAt,'paused-payer',null,0,null,null);
  account.run('wrong-provider','wrong-provider','USD',observedAt,'wrong-payer',null,0,null,null);

  const {items,more} = await f.load({connections:(await connections(f.db)).filter(row => row.id !== 'outside')});
  assert.equal(more,false);
  assert.deepEqual(items,[{
    id:'anomaly:account cloudflare',category:'anomaly',severity:'warning',label:'cloudflare',providerId:'cloudflare',
    href:'/costs?incident=account%20cloudflare#cost-anomaly-account%20cloudflare',at:'2026-01-24',atKind:'date',
    metricId:'cloudflare.daily_billed_usage_cost',amount:{value:'90.0123456789',currency:'USD',unit:'money'},
    limit:{value:'8.75',currency:'USD',unit:'money'}
  }]);
});

test('Cloudflare account, product, and zone anomalies each retain the newest actionable incident', async () => {
  using f = fixture();
  for (const id of ['cloudflare','other-cloudflare','outside']) f.connect(id,{providerId:'cloudflare'});
  f.connect('paused',{providerId:'cloudflare',status:'paused'});
  const product = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,
      billing_account_key,acknowledged_at,healthy_days,resolved_day,resolved_at,cloudflare_product_label,
      cloudflare_product_last_day,cloudflare_product_context,cloudflare_product_receipt_at)
    VALUES (?,?,?,?,'2026-01-24',?,
      '{"kind":"spike","expected":"8.75","observed":"90.0123456789"}','8.75','2026-01-24',?,?,?,?,?,
      ?,?,?,?)`);
  const add = (id: string, connectionId: string, productId: string | null, openedAt: string, label: string | null,
    {acknowledged = false, resolved = false} = {}) => product.run(id,connectionId,
      productId ? `cloudflare.daily_${productId}_billed_usage_cost` : 'cloudflare.daily_billed_usage_cost',
      'USD',openedAt,`private-payer-${connectionId}`,acknowledged ? openedAt : null,resolved ? 2 : 0,
      resolved ? '2026-01-27' : null,resolved ? openedAt : null,label,label ? '2026-01-24' : null,
      label ? JSON.stringify([connectionId,0,'2026-01-01T00:00:00.000Z']) : null,
      label ? '2026-01-25T07:00:00.000Z' : null);
  add('account','cloudflare',null,observedAt,null);
  add('product-z','cloudflare','d1',observedAt,'D1');
  add('product-a','cloudflare','r2',observedAt,'R2');
  add('acknowledged','cloudflare','kv','2026-01-28T11:30:00.000Z','Workers KV',{acknowledged:true});
  add('resolved','cloudflare','stream','2026-01-28T11:30:00.000Z','Stream',{resolved:true});
  add('future','cloudflare','images','2026-01-29T11:30:00.000Z','Images');
  add('outside','outside','r2',observedAt,'R2');
  add('paused','paused','r2',observedAt,'R2');
  const zone = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,
      billing_account_key,acknowledged_at,healthy_days,resolved_day,resolved_at,cloudflare_zone_id,cloudflare_zone_label,
      cloudflare_zone_last_day,cloudflare_zone_context,cloudflare_zone_receipt_at)
    VALUES (?,?,?,'USD','2026-01-24',?,
      '{"kind":"spike","expected":"8.75","observed":"90.0123456789"}','8.75','2026-01-24',
      ?,?,?,?,?,?,?,'2026-01-24',?,'2026-01-25T07:00:00.000Z')`);
  function addZone(id: string, connectionId: string, rawZone: string, label: string, openedAt = observedAt,
    {acknowledged = false, resolved = false} = {}) {
    const zoneId = rawZone.padStart(32,'0');
    zone.run(id,connectionId,'cloudflare.daily_zone_billed_usage_cost/' + zoneId,openedAt,`private-payer-${connectionId}`,
      acknowledged ? openedAt : null,resolved ? 2 : 0,resolved ? '2026-01-27' : null,resolved ? openedAt : null,
      zoneId,label,JSON.stringify([connectionId,0,'2026-01-01T00:00:00.000Z']));
  }
  addZone('zone-z','cloudflare','1','z.example');
  addZone('zone a','cloudflare','2','a.example');
  addZone('older-zone','cloudflare','3','old.example','2026-01-28T10:30:00.000Z');
  addZone('acknowledged-zone','cloudflare','4','done.example','2026-01-28T11:30:00.000Z',{acknowledged:true});
  addZone('resolved-zone','cloudflare','5','resolved.example','2026-01-28T11:30:00.000Z',{resolved:true});
  addZone('future-zone','cloudflare','6','future.example','2026-01-29T11:30:00.000Z');
  addZone('outside-zone','outside','7','outside.example');
  addZone('paused-zone','paused','8','paused.example');
  addZone('other-zone','other-cloudflare','9','other.example');

  const {items,more} = await f.load({connections:(await connections(f.db)).filter(row => row.id !== 'outside')});
  assert.equal(more,false);
  assert.deepEqual(items.map(({id,metricId,detailLabel,href}) => [id,metricId,detailLabel,href]),[
    ['anomaly:account','cloudflare.daily_billed_usage_cost',undefined,'/costs?incident=account#cost-anomaly-account'],
    ['anomaly:other-zone','cloudflare.daily_zone_billed_usage_cost','other.example','/costs?incident=other-zone#cost-anomaly-other-zone'],
    ['anomaly:product-a','cloudflare.daily_r2_billed_usage_cost','R2','/costs?incident=product-a#cost-anomaly-product-a'],
    ['anomaly:zone a','cloudflare.daily_zone_billed_usage_cost','a.example','/costs?incident=zone%20a#cost-anomaly-zone%20a']
  ]);
  assert.deepEqual(items[1]?.amount,{value:'90.0123456789',currency:'USD',unit:'money'});
  assert.deepEqual(items[1]?.limit,{value:'8.75',currency:'USD',unit:'money'});
  assert.doesNotMatch(JSON.stringify(items),/private-payer|2026-01-25T07|0{31}2/);
});

function quota(metricKey: string, options: Partial<QuotaWindowView> = {}): QuotaWindowView {
  return {connectionId:'usage',connectionLabel:'Usage',providerId:'turso',scope:'account',scopeId:'account',resourceName:null,
    metricKey,kind:'included',unit:'rows',currency:null,used:'70',limit:'100',limitKind:'finite',windowType:'calendar',
    windowCadence:'month',windowStart:'2026-01-01T00:00:00.000Z',windowEnd:'2026-02-01T00:00:00.000Z',resetAt:null,
    windowId:'start:2026-01-01T00:00:00.000Z',timezone:'UTC',observedAt,quality:'actual',coverage:'complete',
    sourceRef:'turso.usage',remaining:null,utilizationPercent:null,availability:'available',...options};
}

test('current complete allowances use live settings and exact threshold comparisons', async () => {
  using f = fixture();
  f.connect('usage',{providerId:'turso',createdAt:'2026-01-01'});
  f.connect('paused',{providerId:'turso',status:'paused'});
  f.connect('fixture',{providerId:'fixture'});
  f.sqlite.exec(`UPDATE quota_alert_settings SET thresholds = '[90]'`);
  const windows = [
    quota('threshold',{used:'9007199254740992.4',limit:'10007999171934436',kind:'free_tier'}),
    quota('near-threshold',{used:'899999999999999999.99999999',limit:'1000000000000000000'}),
    quota('crossed',{used:'900000000000000000',limit:'1000000000000000000'}),
    quota('exhausted',{used:'100'}),
    quota('lower-default'),quota('partial',{used:'100',coverage:'partial'}),
    quota('estimated',{used:'100',quality:'estimated'}),quota('expired',{used:'100',windowEnd:now.toISOString()}),
    quota('reset',{used:'100',resetAt:now.toISOString()}),quota('stale',{used:'100',availability:'stale'}),
    quota('old-reading',{used:'100',observedAt:'2026-01-28T10:00:00.000Z'}),
    quota('future-window',{used:'100',windowStart:'2026-01-29T00:00:00.000Z'}),
    quota('future-read',{used:'100',observedAt:'2026-01-29T00:00:00.000Z'}),
    quota('zero',{used:'100',limit:'0'}),quota('unknown',{used:'100',limit:null,limitKind:'unknown'}),
    quota('hard-limit',{used:'100',kind:'hard_limit'}),quota('outside',{used:'100',connectionId:'outside'}),
    quota('paused',{used:'100',connectionId:'paused'}),quota('fixture',{used:'100',connectionId:'fixture',providerId:'fixture'})
  ];
  const {items} = await f.load({windows});
  assert.deepEqual(items.map(({category,metricId,severity,utilization,href}) => [category,metricId,severity,utilization,href]),[
    ['quota','exhausted','critical','100','/usage#quotas'],['quota','crossed','warning','90','/usage#quotas'],
    ['quota','threshold','warning','90','/usage#quotas']
  ]);
  assert.deepEqual(items[1]?.limit,{value:'1000000000000000000',currency:null,unit:'rows'});
});

test('upcoming unpaid renewals span UTC month-end and a corrected charge makes a previously paid renewal actionable', async () => {
  using f = fixture();
  f.connect('payer',{providerId:'digitalocean',status:'paused'});
  f.connect('fixture',{providerId:'fixture'});
  const rows = f.sqlite.prepare(`INSERT INTO fixed_contracts
    (id,name,billing_mode,connection_id,cadence,starts_on,ends_on,first_renewal_on,amount,currency,tax_treatment,tax_amount,archived_at,url)
    VALUES (?,?,COALESCE(?,'manual'),?,?,'2025-09-01',?,?,'20.123456789','USD',?,?,?,'https://private.example/signed')`);
  rows.run('today','Due today',null,null,'yearly',null,'2025-10-28','unknown',null,null);
  f.sqlite.exec("UPDATE fixed_contracts SET starts_on='2025-01-01', first_renewal_on='2025-01-28' WHERE id='today'");
  rows.run('month-end','Month end',null,null,'monthly',null,'2025-10-31','excluded','1.25',null);
  rows.run('through','Seventh day','connection','payer','monthly',null,'2025-10-04','included',null,null);
  rows.run('beyond','Eighth day',null,null,'monthly',null,'2025-10-05','included',null,null);
  rows.run('ended','Ended',null,null,'monthly','2026-02-02','2025-10-02','included',null,null);
  rows.run('archived','Archived',null,null,'monthly',null,'2025-10-02','included',null,observedAt);
  rows.run('fixture','Fixture','connection','fixture','monthly',null,'2025-10-02','included',null,null);
  rows.run('paid','Paid','connection','payer','monthly',null,'2025-10-01','included',null,null);
  f.sqlite.exec(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,
    billed_cost,metric_id,grain,scope,completeness,observed_at,charge_period_start,charge_period_end,billing_account_key)
    VALUES ('payer','invoice','digitalocean/1','provider_api','private evidence','USD','20.123456789','digitalocean.fee','billing_cycle',
      'account','complete','2026-01-27T00:00:00.000Z','2026-02-01T00:00:00.000Z','2026-02-02T00:00:00.000Z','payer account')`);
  const charge = (await listEligibleCharges(f.db,'paid','2026-02-01'))[0];
  assert.ok(charge);
  assert.equal(await linkContractCharge(f.db,'paid',1,'2026-02-01','invoice',charge.evidence),true);

  const first = (await f.load()).items;
  assert.deepEqual(first.map(({category,label,at,atKind,href}) => [category,label,at,atKind,href]),[
    ['renewal','Due today','2026-01-28','date','/costs/contracts/today'],
    ['renewal','Month end','2026-01-31','date','/costs/contracts/month-end'],
    ['renewal','Seventh day','2026-02-04','date','/costs/contracts/through']
  ]);
  assert.equal(first[0]?.amount,undefined);
  assert.deepEqual(first[1]?.amount,{value:'21.373456789',currency:'USD',unit:'money'});
  assert.equal(first[2]?.providerId,'digitalocean');
  assert.doesNotMatch(JSON.stringify(first),/private.example|payer account/);
  f.sqlite.exec("UPDATE cost_records SET billed_cost='20.00' WHERE source_record_key='invoice'");
  assert.deepEqual((await f.load()).items.map(({label}) => label),['Due today','Month end','Paid','Seventh day']);
});

test('critical items precede warnings and results cap at eight or twenty-four with stable ties', async () => {
  using f = fixture();
  f.connect('broken',{lastError:'timeout'});
  f.connect('budget');
  f.connect('usage',{providerId:'turso'});
  for (let number = 29; number >= 0; number--) insertBudget(f.sqlite,`budget-${String(number).padStart(2,'0')}`,'budget');
  const windows = [quota('full',{used:'100'})];
  const compact = await f.load({windows});
  const expanded = await f.load({windows,expanded:true});
  assert.equal(compact.more,true);
  assert.equal(expanded.more,true);
  assert.equal(compact.items.length,8);
  assert.equal(expanded.items.length,24);
  assert.deepEqual(expanded.items.slice(0,8),compact.items);
  assert.equal(expanded.items[0]?.category,'collection');
  assert.equal(expanded.items[1]?.href,'/alerts?alert=budget-00#alert-budget-00');
  assert.equal(expanded.items.at(-1)?.href,'/alerts?alert=budget-22#alert-budget-22');

  f.sqlite.exec("DELETE FROM threshold_alerts WHERE id <> 'budget-00'");
  const reduced = await f.load({windows:[...windows,quota('warn',{used:'90'})]});
  assert.equal(reduced.more,false);
  assert.deepEqual(reduced.items.map(({severity}) => severity),['critical','critical','critical','warning']);
});

test('the first Pacific date shows a verified final-day budget alert with notifications disabled',async()=>{
  using f = fixture();
  const closed = '2026-12-01T08:00:00.000Z';
  f.connect('v',{providerId:'vercel',lastCollectedAt:closed});
  f.sqlite.prepare("INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES ('v','account',?,'USD','account','daily','34',0,'initial')").run(vercelBilledMetric);
  f.sqlite.prepare(`INSERT INTO threshold_alerts(id,connection_id,kind,resource_id,metric_id,currency,unit,amount,
      limit_value,threshold,period_start,period_end,created_at)
    VALUES ('nov','v','budget_threshold','account',?,'USD','money','100','34','34','2026-11-01T07:00:00.000Z',?,?)`)
    .run(vercelBilledMetric,closed,closed);
  const payer = await accountKey('vercel','org_example');
  const charge = f.sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
    focus_input_version,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,billed_cost,metric_id,
    grain,scope,completeness,observed_at) VALUES ('v',?,'vercel/2','native_focus',?,'1.3',?,'USD',?,?,?,?,?,'daily','account','complete',?)`);
  function put(day:number,amount:string) {
    const date = '2026-11-'+String(day).padStart(2,'0');
    const {periodStart,periodEnd} = pacificDay(date);
    charge.run(JSON.stringify([vercelBilledMetric,'organization/org_example','USD',periodStart,periodEnd]),
      vercelChargeDocs,payer,periodStart,periodEnd,date,amount,vercelBilledMetric,periodEnd);
  }
  const alerts = async (at:string) => (await f.load({now:new Date(at)})).items.filter(item=>item.category==='budget');
  for (let day=1;day<30;day++) put(day,'1');
  assert.deepEqual(await alerts(closed),[]);
  put(30,'5.5');
  assert.deepEqual((await alerts('2026-12-02T07:59:59.999Z')).map(({id,amount,href})=>[id,amount?.value,href]),
    [['budget:nov','34.5','/alerts?alert=nov#alert-nov']]);
  assert.deepEqual(await alerts('2026-12-02T08:00:00.000Z'),[]);
});

test('Overview follows the selected AI/ML wallet and links the existing payer incident', async () => {
  using f = fixture();
  const original = '10000000-0000-4000-8000-000000000020';
  const selected = '10000000-0000-4000-8000-000000000021';
  const incidentId = '10000000-0000-4000-8000-000000000022';
  const day = '2026-01-27';
  const payer = 'd'.repeat(64);
  f.connect(original,{providerId:'aimlapi',status:'paused'});
  f.connect(selected,{providerId:'aimlapi',label:'Current wallet'});
  f.sqlite.prepare('UPDATE cost_anomaly_notification_settings SET aimlapi_connection_id=? WHERE id=1').run(selected);
  f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key)
    VALUES (?,?,'aimlapi.daily_reported_model_cost','USD',?,?,?,'2',?,?)`)
    .run(incidentId,original,day,observedAt,JSON.stringify({kind:'spike',observed:'12',expected:'2'}),day,payer);
  const anomalies = async () => (await f.load()).items.filter(({category})=>category==='anomaly');
  assert.deepEqual(await anomalies(),[]);
  f.sqlite.prepare(`INSERT INTO aimlapi_wallet_forecast_receipts
    (connection_id,generation,billing_account_key,observed_at,collected_at,posting_date) VALUES (?,0,?,?,?,?)`)
    .run(selected,payer,observedAt,observedAt,day);
  f.sqlite.prepare('UPDATE connections SET collection_sources=? WHERE id=?')
    .run(JSON.stringify([{id:'aimlapi-wallet',status:'available'}]),selected);
  assert.deepEqual((await anomalies()).map(({id,label,href,incidentHref})=>[id,label,href,incidentHref]),[[
    'anomaly:'+incidentId,'Current wallet',
    '/costs?aimlapiAnomaly=1&aimlapiAnomalyConnection='+selected+'&aimlapiAnomalyDate='+day+'#aimlapi-cost-anomaly-title',
    '/costs?incident='+incidentId+'#cost-anomaly-'+incidentId
  ]]);
  f.sqlite.prepare('UPDATE connections SET generation=1 WHERE id=?').run(selected);
  assert.deepEqual(await anomalies(),[]);
});

test('Overview shows one actionable AI/ML model per selected, verified wallet and keeps account attention', async () => {
  using f = fixture();
  const original = '10000000-0000-4000-8000-000000000030';
  const selected = '10000000-0000-4000-8000-000000000031';
  const replacement = '10000000-0000-4000-8000-000000000032';
  const day = '2026-01-27';
  const payer = 'd'.repeat(64);
  const otherPayer = 'e'.repeat(64);
  f.connect(original,{providerId:'aimlapi',status:'paused'});
  f.connect(selected,{providerId:'aimlapi',label:'Selected wallet'});
  f.connect(replacement,{providerId:'aimlapi',label:'Replacement wallet'});
  const saveSelection = (id: string, model: boolean) => {
    f.sqlite.prepare('UPDATE cost_anomaly_notification_settings SET aimlapi_connection_id=?,aimlapi_model_connection_id=? WHERE id=1')
      .run(id,model ? id : null);
  };
  saveSelection(selected,false);
  const wallet = f.sqlite.prepare(`INSERT INTO aimlapi_wallet_forecast_receipts
    (connection_id,generation,billing_account_key,observed_at,collected_at,posting_date) VALUES (?,0,?,?,?,?)`);
  for (const id of [selected,replacement]) {
    wallet.run(id,payer,observedAt,observedAt,day);
    f.sqlite.prepare('UPDATE connections SET collection_sources=? WHERE id=?')
      .run(JSON.stringify([{id:'aimlapi-wallet',status:'available'}]),id);
  }
  const opening = JSON.stringify({kind:'spike',observed:'12',expected:'2'});
  const metric = 'aimlapi.daily_reported_model_cost';
  f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key)
    VALUES ('account',?,?,'USD',?,?,?,'2',?,?)`).run(original,metric,day,observedAt,opening,day,payer);
  const insertModel = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key,
      aimlapi_model_id,aimlapi_model_label,aimlapi_model_last_day,aimlapi_model_last_receipt_at,aimlapi_model_last_connection_id,
      aimlapi_model_generation,aimlapi_model_opening_evidence,acknowledged_at)
    VALUES (?,?,?,'USD',?,?,?,'2',?,?,?,?,?,?,?,?,'[]',?)`);
  function model(id: string, minute: string, options: {payer?: string; connection?: string; generation?: number; acknowledged?: boolean} = {}) {
    const accountKey = options.payer ?? payer;
    const label = 'fixture/' + id;
    const modelId = 'model/' + encodeURIComponent(label);
    insertModel.run(id,original,metric+'/'+accountKey+'/'+modelId,day,'2026-01-28T11:'+minute+':00.000Z',opening,
      day,accountKey,modelId,label,day,observedAt,options.connection ?? selected,options.generation ?? 0,
      options.acknowledged ? now.toISOString() : null);
  }
  model('latest','25');
  model('previous','20');
  model('other-payer','45',{payer:otherPayer});
  model('old-generation','40',{generation:1});
  model('acknowledged','35',{acknowledged:true});
  model('old-connection','30',{connection:original});
  const anomalies = async () => (await f.load({expanded:true})).items.filter(({category})=>category==='anomaly');
  assert.deepEqual((await anomalies()).map(({id})=>id),['anomaly:account']);

  saveSelection(selected,true);
  const visible = await anomalies();
  assert.deepEqual(visible.map(({id})=>id),['anomaly:latest','anomaly:account']);
  assert.deepEqual(visible[0],{
    id:'anomaly:latest',category:'anomaly',severity:'warning',label:'Selected wallet',providerId:'aimlapi',
    at:day,atKind:'date',metricId:metric,detailLabel:'fixture/latest',
    amount:{value:'12',currency:'USD',unit:'money'},limit:{value:'2',currency:'USD',unit:'money'},
    href:'/costs?aimlapiAnomaly=1&aimlapiAnomalyConnection='+selected+'&aimlapiAnomalyDate='+day+'#aimlapi-cost-anomaly-title',
    incidentHref:'/costs?incident=latest#cost-anomaly-latest'
  });
  assert.ok(!JSON.stringify(visible).includes(payer));
  const outsideScope = (await connections(f.db)).filter(connection => connection.id !== selected);
  assert.deepEqual((await f.load({connections:outsideScope})).items.filter(({category})=>category==='anomaly'),[]);
  const aged = (await f.load({now:new Date('2026-04-03T12:00:00.000Z')})).items.find(({id})=>id==='anomaly:latest');
  assert.equal(aged?.href,'/costs?incident=latest#cost-anomaly-latest');

  f.sqlite.prepare("UPDATE cost_anomaly_incidents SET acknowledged_at=? WHERE id='latest'").run(now.toISOString());
  assert.deepEqual((await anomalies()).map(({id})=>id),['anomaly:previous','anomaly:account']);
  saveSelection(replacement,true);
  assert.deepEqual((await anomalies()).map(({id})=>id),['anomaly:account']);

  f.sqlite.prepare("UPDATE cost_anomaly_incidents SET aimlapi_model_last_connection_id=? WHERE id='previous'").run(replacement);
  assert.deepEqual((await anomalies()).map(({id,label,href})=>[id,label,href]),[
    ['anomaly:previous','Replacement wallet','/costs?aimlapiAnomaly=1&aimlapiAnomalyConnection='+replacement+
      '&aimlapiAnomalyDate='+day+'#aimlapi-cost-anomaly-title'],
    ['anomaly:account','Replacement wallet','/costs?aimlapiAnomaly=1&aimlapiAnomalyConnection='+replacement+
      '&aimlapiAnomalyDate='+day+'#aimlapi-cost-anomaly-title']
  ]);
  f.sqlite.prepare("UPDATE connections SET status='partial',last_attempt_at=? WHERE id=?").run(now.getTime(),replacement);
  assert.deepEqual(await anomalies(),[]);
  f.sqlite.prepare("UPDATE connections SET status='connected',generation=1 WHERE id=?").run(replacement);
  assert.deepEqual(await anomalies(),[]);
});

test('Kimi product attention follows the selected verified payer and links to the original dated evidence', async () => {
  using f = fixture();
  const payer = 'a'.repeat(64);
  f.connect('original',{providerId:'moonshot'});
  f.connect('selected',{providerId:'moonshot'});
  const product = 'product/Kimi/API/Input';
  const metric = 'moonshot.daily_billed_fee';
  const identity = f.sqlite.prepare('INSERT INTO moonshot_forecast_payers VALUES (?,?,?,?)');
  identity.run('selected',payer,'USD',observedAt);
  f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,billing_account_key,opened_day,opened_at,opening_assessment,recovery_threshold,
      last_anomaly_day,moonshot_product_id,moonshot_product_label,moonshot_product_last_day,moonshot_product_last_receipt_at,
      moonshot_product_last_connection_id,moonshot_product_generation)
    VALUES ('opening','original',?,'USD',?,'2026-01-24',?,'{"kind":"spike","expected":"1","observed":"4"}','1','2026-01-24',
      ?,'Kimi · API · Input','2026-01-26',?,'selected',0)`).run([metric,payer,product].join('/'),payer,observedAt,product,observedAt);
  const attention = async () => (await f.load()).items.filter(item=>item.category==='anomaly');
  assert.deepEqual(await attention(),[]);
  f.sqlite.exec("UPDATE cost_anomaly_notification_settings SET moonshot_connection_id='selected',moonshot_product_connection_id='selected'");
  const [item] = await attention();
  assert.equal(item?.label,'selected');
  assert.equal(item?.detailLabel,'Kimi · API · Input');
  assert.equal(item?.incidentHref,'/costs?incident=opening#cost-anomaly-opening');
  const link = new URL(item!.href,'https://dashboard.example');
  assert.equal(link.searchParams.get('moonshotDate'),'2026-01-24');
  assert.equal(link.searchParams.get('moonshotConnection'),'original');
  assert.equal(link.searchParams.get('moonshotProduct'),product);
  f.sqlite.prepare("UPDATE moonshot_forecast_payers SET billing_account_key=? WHERE connection_id='selected'").run('b'.repeat(64));
  assert.deepEqual(await attention(),[]);
  f.sqlite.prepare("UPDATE moonshot_forecast_payers SET billing_account_key=? WHERE connection_id='selected'").run(payer);
  f.sqlite.exec("UPDATE connections SET generation=1 WHERE id='selected'");
  assert.deepEqual(await attention(),[]);
  f.sqlite.exec("UPDATE connections SET generation=0, status='paused' WHERE id='selected'");
  assert.deepEqual(await attention(),[]);
});

test('scoped Attention does not substitute timestamped staleness for an undated failure',async()=>{
  using f = fixture();
  f.connect('broken',{lastError:'timeout',lastCollectedAt:'2026-01-28T08:00:00.000Z'});
  f.connect('stale',{lastCollectedAt:'2026-01-28T08:00:00.000Z'});
  f.connect('paused',{status:'paused',lastError:'timeout'});
  const base = {connections:await connections(f.db),windows:[],now};
  const dated = await loadDashboardAttention(f.db,{...base,scope:{observedFrom:'2026-01-28T08:00:00.000Z',
    observedTo:'2026-01-28T09:00:00.000Z'}});
  assert.deepEqual(dated.items.map(item=>item.id),['stale:stale']);
  const currency = await loadDashboardAttention(f.db,{...base,scope:{currency:'USD'}});
  assert.deepEqual(currency.items,[]);
});

test('scoped financial Attention applies raw dates, currency and metric before anomaly and budget limits',async()=>{
  using f = fixture();
  f.connect('oci',{providerId:'oci'});
  const opening = JSON.stringify({kind:'spike',expected:'1',observed:'10'});
  const account = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key)
    VALUES (?,'oci','oci.daily_cost',?,?,?,?, '1',?,'tenant')`);
  account.run('inside','USD','2026-01-24','2026-01-25T12:00:00.000Z',opening,'2026-01-24');
  account.run('other-currency','EUR','2026-01-24',observedAt,opening,'2026-01-24');
  const dimension = f.sqlite.prepare(`INSERT INTO oci_cost_dimension_incidents
    (id,connection_id,billing_account_key,currency,scope_kind,resource_id,resource_label,source_record_key,receipt_observed_at,
      opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,last_assessed_day,last_assessed_connection_id,last_assessed_generation)
    VALUES (?,'oci','tenant','USD',?,?,?, 'key',?,?,?,?,'1',?,?,'oci',0)`);
  dimension.run('included','service','service/included','Included',observedAt,'2026-01-24',
    '2026-01-25T11:00:00.000Z',opening,'2026-01-24','2026-01-24');
  dimension.run('outside-day','service','service/outside','Outside date',observedAt,'2026-01-28',observedAt,opening,'2026-01-28','2026-01-28');
  dimension.run('outside-section','resource','resource/outside','Outside section',observedAt,'2026-01-24',
    '2026-01-26T11:00:00.000Z',opening,'2026-01-24','2026-01-24');
  const budget = f.sqlite.prepare(`INSERT INTO threshold_alerts(id,connection_id,kind,resource_id,metric_id,currency,unit,
    amount,limit_value,threshold,period_start,period_end,created_at)
    VALUES (?,'oci','budget_threshold',?,'oci.daily_cost','USD','money','10','1','1','2026-01-01','2026-02-01',?)`);
  budget.run('valid','valid','2026-01-24T00:00:00.000Z');
  for (let i = 0; i < 30; i++) budget.run('new-'+i,'new-'+i,observedAt);
  const report = await loadDashboardAttention(f.db,{connections:await connections(f.db),windows:[],now,scope:{
    currency:'USD',sectionMetrics:{ids:['oci.daily_cost','oci.daily_service_cost'],other:false},
    from:'2026-01-24',to:'2026-01-24',observedFrom:'2026-01-24T00:00:00.000Z',observedTo:'2026-01-25T00:00:00.000Z'
  }});
  assert.deepEqual(report.items.map(item=>item.id),['budget:valid','anomaly:inside','anomaly:included']);
  assert.equal(report.more,false);
});


test('scoped Overview widgets share one latest quota read without capping Attention at the resource preview',async()=>{
  using f = fixture();
  f.connect('usage',{providerId:'turso'});
  f.sqlite.exec("UPDATE connections SET lease_token='quota-test' WHERE id='usage'");
  const windows = Array.from({length:8},(_,index)=>quota('turso.organization_rows_read',{
    used:'95',scope:'resource',scopeId:'order/'+index
  }));
  for (const statement of quotaWindowWrites(f.db,{connectionId:'usage',generation:0,leaseToken:'quota-test'},windows)) {
    await statement.run();
  }
  const filters:DashboardFilterState = {active:true,invalid:false,accounts:[{id:'usage',label:'Usage',providerId:'turso'}],
    projects:[],sections:[],filters:{connection:'usage'}};
  const request = {now,timeZone:'UTC',authenticated:true};
  const count = ()=>f.reads.filter(sql=>sql.includes('WITH latest AS') && sql.includes('FROM quota_windows q')).length;
  const readQuotaWindows = requestScopedQuotaReader(f.db);
  const [attention,resources] = await Promise.all([
    loadOverviewScopedAttention(f.db,filters,{...request,readQuotaWindows}),
    loadOverviewScopedResourceOutlook(f.db,filters,{...request,readQuotaWindows})
  ]);
  assert.equal(count(),1);
  assert.equal(attention?.items.filter(row=>row.category==='quota').length,8);
  assert.equal(resources?.outlook.freeQuotas.rows.length,6);

  await loadOverviewScopedAttention(f.db,filters,{...request,readQuotaWindows:requestScopedQuotaReader(f.db)});
  assert.equal(count(),2);
  await loadOverviewScopedResourceOutlook(f.db,filters,{...request,readQuotaWindows:requestScopedQuotaReader(f.db)});
  assert.equal(count(),3);
});

test('scoped Attention avoids connection and quota reads for invalid, unauthorized or unselected filters',async()=>{
  using f = fixture();
  f.connect('first');
  f.connect('second');
  const state:DashboardFilterState = {active:true,invalid:false,accounts:[
    {id:'first',label:'First',providerId:'anthropic'},{id:'second',label:'Second',providerId:'anthropic'}
  ],projects:[],sections:[],filters:{section:'balance'}};
  const options = {now,timeZone:'UTC',authenticated:true};
  assert.equal(await loadOverviewScopedAttention(f.db,state,{...options,authenticated:false}),null);
  assert.equal(await loadOverviewScopedAttention(f.db,{...state,invalid:true},options),null);
  assert.equal((await loadOverviewScopedAttention(f.db,state,options))?.state,'choose_connection');
  assert.deepEqual(f.reads,[]);
});

test('Kimi account Attention verifies the current payer and currency before choosing an incident',async()=>{
  using f = fixture();
  f.connect('kimi',{providerId:'moonshot',status:'partial',lastError:'timeout'});
  const payerA = 'a'.repeat(64);
  const payerB = 'b'.repeat(64);
  const insert = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key)
    VALUES (?,'kimi','moonshot.daily_billed_fee',?,?,?,?, '1','2026-01-25',?)`);
  insert.run('former-payer','USD','2026-01-25','2026-01-27T11:00:00.000Z','{"kind":"spike","expected":"1","observed":"777"}',payerA);
  const read = async (scoped:boolean) => (await loadDashboardAttention(f.db,{now,windows:[],connections:await connections(f.db),
    ...(scoped && {scope:{}})})).items;
  const anomalyIds = async (scoped:boolean) => (await read(scoped)).filter(item=>item.category==='anomaly').map(item=>item.id);
  const legacy = await anomalyIds(false);
  const unverified = await anomalyIds(true);
  f.sqlite.prepare(`INSERT INTO moonshot_forecast_payers VALUES ('kimi',?,'USD',?)`).run(payerB,observedAt);
  const afterSwitch = await Promise.all([anomalyIds(false),anomalyIds(true)]);
  insert.run('wrong-native-currency','CNY','2026-01-25','2026-01-28T09:00:00.000Z','{"kind":"spike","expected":"1","observed":"33"}',payerB);
  insert.run('current-payer','USD','2026-01-24','2026-01-26T10:00:00.000Z','{"kind":"spike","expected":"1","observed":"4"}',payerB);
  const withCurrent = await Promise.all([anomalyIds(false),anomalyIds(true)]);

  assert.deepEqual(afterSwitch,[[],[]],'the previous payer must be excluded with and without dashboard filters');
  assert.deepEqual(legacy,['anomaly:former-payer']);
  assert.deepEqual(unverified,[],'filtered Attention requires a saved organization checkpoint');
  assert.deepEqual(withCurrent,[['anomaly:current-payer'],['anomaly:current-payer']]);
  assert.equal((await read(true)).find(item=>item.category==='collection')?.errorCode,'timeout');
});

test('GitHub product Attention requires a current generation and a published receipt before selection',async()=>{
  using f = fixture();
  f.connect('gh',{providerId:'github'});
  f.sqlite.exec(`UPDATE connections SET generation=1 WHERE id='gh';
    UPDATE cost_anomaly_notification_settings SET github_connection_id='gh',github_product_connection_id='gh' WHERE id=1`);
  const knownPayer = '4'.repeat(64);
  const insert = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,
      billing_account_key,github_product_id,github_product_label,github_product_last_day,github_product_last_receipt_at,
      github_product_last_connection_id,github_product_generation)
    VALUES (?,'gh',?,'USD','2026-01-25',?,'{"kind":"spike","expected":"1","observed":"4"}','1','2026-01-25',
      ?,?,?,'2026-01-25',?,'gh',?)`);
  const add = (id:string,openedAt:string,receiptAt:string,generation:number) =>
    insert.run(id,'github.daily_metered_cost/product/'+id,openedAt,knownPayer,'product/'+id,id,receiptAt,generation);
  add('old-generation','2026-01-28T11:50:00.000Z',observedAt,0);
  add('unpublished','2026-01-28T11:51:00.000Z','2026-01-28T11:30:00.000Z',1);
  const read = async (scoped:boolean) => (await loadDashboardAttention(f.db,{now,windows:[],connections:await connections(f.db),
    ...(scoped && {scope:{currency:'USD'}})})).items.filter(item=>item.category==='anomaly').map(item=>item.id);
  const before = await Promise.all([read(false),read(true)]);
  add('current','2026-01-26T11:05:00.000Z',observedAt,1);
  assert.deepEqual(before,[[],[]]);
  assert.deepEqual(await Promise.all([read(false),read(true)]),[['anomaly:current'],['anomaly:current']]);
});

test('scoped Kimi account Attention follows a verified payer to a replacement credential',async()=>{
  using f = fixture();
  f.connect('origin',{providerId:'moonshot',lastCollectedAt:'2026-01-26T00:00:00.000Z'});
  f.connect('replacement',{providerId:'moonshot',status:'partial',lastError:'timeout'});
  const payer = 'b'.repeat(64);
  const formerPayer = 'a'.repeat(64);
  const day = '2026-01-25';
  f.sqlite.prepare(`INSERT INTO moonshot_forecast_payers VALUES ('replacement',?,'USD',?)`).run(payer,observedAt);
  const episode = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key)
    VALUES (?,?,'moonshot.daily_billed_fee','USD',?,?,'{"kind":"spike","expected":"1","observed":"9"}','1',?,?)`);
  episode.run('matching-origin','origin',day,'2026-01-27T09:00:00.000Z',day,payer);
  episode.run('former','replacement',day,'2026-01-28T09:00:00.000Z',day,formerPayer);
  const receipt = '2026-01-26T01:00:00.000Z';
  f.sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
    billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES ('origin',?,'moonshot/1','provider_api','https://platform.kimi.ai/docs/admin-api/billing-daily-bills',?,'USD',
      '2026-01-24T16:00:00.000Z','2026-01-25T16:00:00.000Z',?,'9','moonshot.daily_billed_fee','daily','account','complete',?)`)
    .run(JSON.stringify(['moonshot.daily_billed_fee',payer,day]),payer,day,receipt);
  const read = async () => (await loadDashboardAttention(f.db,{now,windows:[],scope:{currency:'USD'},
    connections:(await connections(f.db)).filter(connection=>connection.id==='replacement')}))
    .items.filter(item=>item.category==='anomaly');
  assert.deepEqual(await read(),[]);
  f.sqlite.prepare("UPDATE connections SET last_collected_at=? WHERE id='origin'").run(receipt);
  assert.deepEqual((await read()).map(item=>[item.id,item.href]),[
    ['anomaly:matching-origin','/costs?moonshotAnomaly=1&moonshotConnection=origin&moonshotDate=2026-01-25#moonshot-cost-anomaly-title']
  ]);
  const actual = await loadMoonshotCostAnomalies(f.db,now,{connectionId:'origin',date:day});
  assert.equal(actual.state,'assessed');
  assert.equal(actual.series[0]?.assessment.observed,'9');
  const replacement = await loadMoonshotCostAnomalies(f.db,now,{connectionId:'replacement',date:day});
  assert.equal(replacement.series[0]?.assessment.observed,undefined);

  // A current payer change does not erase the old dated evidence used by the link.
  f.sqlite.prepare("INSERT INTO moonshot_forecast_payers VALUES ('origin',?,'USD',?)")
    .run(formerPayer,'2026-01-28T09:00:00.000Z');
  f.sqlite.prepare("UPDATE connections SET last_collected_at=? WHERE id='origin'").run('2026-01-28T09:00:00.000Z');
  assert.deepEqual((await read()).map(item=>item.id),['anomaly:matching-origin']);

  // An import of that other payer into the actual lookback makes the origin's review ambiguous.
  const earlierDay = '2026-01-24';
  f.sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
    billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES ('origin',?,'moonshot/1','provider_api','https://platform.kimi.ai/docs/admin-api/billing-daily-bills',?,'USD',
      '2026-01-23T16:00:00.000Z','2026-01-24T16:00:00.000Z',?,'9','moonshot.daily_billed_fee','daily','account','complete',?)`)
    .run(JSON.stringify(['moonshot.daily_billed_fee',formerPayer,earlierDay]),formerPayer,earlierDay,receipt);
  assert.equal((await loadMoonshotCostAnomalies(f.db,now,{connectionId:'origin',date:day})).state,'ambiguous_scope');
  assert.deepEqual(await read(),[]);
});

test('scoped Kimi account Attention excludes organization and origin publication after the request clock',async()=>{
  using f = fixture();
  const future = new Date(now.getTime()+1).toISOString();
  f.connect('origin',{providerId:'moonshot'});
  f.connect('selected',{providerId:'moonshot',lastCollectedAt:future});
  const payer = 'b'.repeat(64);
  const day = '2026-01-25';
  f.sqlite.prepare(`INSERT INTO moonshot_forecast_payers VALUES ('selected',?,'USD',?)`).run(payer,future);
  f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key)
    VALUES ('known-origin','origin','moonshot.daily_billed_fee','USD',?,?,'{"kind":"spike","expected":"1","observed":"9"}','1',?,?)`)
    .run(day,'2026-01-27T09:00:00.000Z',day,payer);
  f.sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
    billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES ('origin',?,'moonshot/1','provider_api','https://platform.kimi.ai/docs/admin-api/billing-daily-bills',?,'USD',
      '2026-01-24T16:00:00.000Z','2026-01-25T16:00:00.000Z',?,'9','moonshot.daily_billed_fee','daily','account','complete',?)`)
    .run(JSON.stringify(['moonshot.daily_billed_fee',payer,day]),payer,day,'2026-01-26T01:00:00.000Z');
  const read = async () => (await loadDashboardAttention(f.db,{now,windows:[],scope:{currency:'USD'},
    connections:(await connections(f.db)).filter(connection=>connection.id==='selected')}))
    .items.filter(item=>item.category==='anomaly').map(item=>item.id);
  const futureSelected = await read();
  f.sqlite.prepare("UPDATE connections SET last_collected_at=? WHERE id='selected'").run(observedAt);
  f.sqlite.prepare("UPDATE moonshot_forecast_payers SET observed_at=? WHERE connection_id='selected'").run(observedAt);
  f.sqlite.prepare("UPDATE connections SET last_collected_at=? WHERE id='origin'").run(future);
  const futureOrigin = await read();
  f.sqlite.prepare("UPDATE connections SET last_collected_at=? WHERE id='origin'").run(observedAt);
  const published = await read();
  assert.deepEqual([futureSelected,futureOrigin,published],[[],[],['anomaly:known-origin']]);
});
