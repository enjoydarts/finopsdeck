import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, decryptCredentials } from '../../../packages/core/src/security.ts';
import { formatCalendarDate, formatDateTime, t } from '../../../packages/i18n/src/index.ts';
import { evaluateDailyCostAnomaly } from '../../../packages/pricing/src/anomalies.ts';
import { pacificDay } from '../../../packages/plugin-sdk/src/time.ts';
import { moonshotReportingDay } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { deliverScheduledWebhook, deliverWebhook, validWebhook } from '../../../packages/notifications/src/index.ts';
import { loadAimlapiOpeningEvidence } from '../src/lib/server/aimlapi-cost-anomaly-tracking.ts';
import { formatAlertValue } from '../src/lib/alert-values.ts';
import { getCostAnomalyNotificationSettings, setCostAnomalyNotifications } from '../src/lib/server/cost-anomaly-notification-settings.ts';
import {
  drainNotificationOutbox, notificationChannels, ociDimensionDigestWrite, queueNotificationTest, removeNotificationChannel,
  saveNotificationChannel
} from '../src/lib/server/notifications.ts';

const slack = 'https://hooks.slack.com/services/T12345678/B12345678/' + 'x'.repeat(24);
const discord = 'https://discord.com/api/webhooks/123456789012345678/' + 'y'.repeat(64);

function fixture(provider = 'openai') {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const migration of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(migration, migrations), 'utf8'));
  }
  sqlite.exec("INSERT INTO admin VALUES (1, 'hash', 'https://admin.example', 'ja', 'Asia/Tokyo', 'USD', '2026-01-01')");
  sqlite.prepare(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at)
    VALUES ('c', ?, 'private connection label', 'connected', '2026-01-01', 0)`).run(provider);
  function prepare(query: string, args: SQLInputValue[] = []) {
    const statement = sqlite.prepare(query);
    return {
      bind: (...values: SQLInputValue[]) => prepare(query, values),
      run: async () => ({ meta: statement.run(...args) }),
      first: async () => statement.get(...args) ?? null,
      all: async () => ({ results: statement.all(...args) })
    };
  }
  const batch=async (statements:ReadonlyArray<ReturnType<typeof prepare>>)=>{
    sqlite.exec('BEGIN');
    try {
      const results=[];
      for (const statement of statements) results.push(await statement.run());
      sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw error;
    }
  };
  const env = { DB: { prepare,batch } as unknown as D1Database, DATA_ENCRYPTION_KEY_V1: createToken() };
  const open = (id: string) => sqlite.prepare(`
    INSERT INTO alerts (id, connection_id, kind, created_at) VALUES (?, 'c', 'connection_failed', '2026-11-29T10:00:00Z')
    ON CONFLICT DO NOTHING
  `).run(id);
  const revision = () => sqlite.prepare("SELECT revision FROM notification_channels WHERE kind = 'slack'").get()!.revision as string;
  return { env, sqlite, open, revision };
}

const anomalyAssessment = {kind:'spike',expected:'0.1250000001',observed:'12.0000000009'};

test('Kimi balance delivery rechecks the payer and consent after claiming the message', async () => {
  const openedAt = '2026-03-03T00:00:00.000Z';
  const now = Date.parse('2026-03-03T00:10:00.000Z');
  const payer = 'a'.repeat(64);
  for (const scenario of ['same-payer-failure','payer-switch','consent-revoked'] as const) {
    const {env,sqlite} = fixture('moonshot');
    try {
      await saveNotificationChannel(env,'slack','',slack,true);
      sqlite.exec("UPDATE connections SET status='partial',last_error='timeout' WHERE id='c'");
      sqlite.prepare(`INSERT INTO moonshot_forecast_payers(connection_id,billing_account_key,currency,observed_at)
        VALUES ('c',?,'CNY',?)`).run(payer,openedAt);
      sqlite.prepare(`INSERT INTO moonshot_wallet_receipts(connection_id,generation,billing_account_key,currency,observed_at,latest_bill_day)
        SELECT id,generation,?,'CNY',?,'2026-03-02' FROM connections WHERE id='c'`).run(payer,openedAt);
      sqlite.prepare("INSERT INTO alerts (id,connection_id,kind,created_at) VALUES ('kimi-wallet','c','low_balance',?)").run(openedAt);
      sqlite.exec(`INSERT INTO balance_alert_details (alert_id,resource_id,metric_id,currency,amount,threshold)
        VALUES ('kimi-wallet','account','moonshot.admin_available_balance','CNY','1','10');
        INSERT INTO balance_rules (connection_id,revision,resource_id,metric_id,currency,threshold,notify,active_alert_id)
        VALUES ('c','rule','account','moonshot.admin_available_balance','CNY','10',1,'kimi-wallet');`);
      sqlite.prepare(`INSERT INTO notification_outbox (channel,alert_id,locale,time_zone,due_at)
        VALUES ('slack','kimi-wallet','en','UTC',?)`).run(now);
      const prepare = env.DB.prepare.bind(env.DB);
      env.DB.prepare = sql => {
        const statement = prepare(sql);
        if (!sql.includes('SELECT n.kind, n.revision, n.encrypted')) return statement;
        const bind = statement.bind.bind(statement);
        statement.bind = (...args) => {
          const bound = bind(...args);
          const first = bound.first.bind(bound);
          bound.first = (async () => {
            const job = await first();
            if (scenario === 'payer-switch') sqlite.prepare(`UPDATE moonshot_forecast_payers
              SET billing_account_key=?,observed_at=? WHERE connection_id='c'`)
              .run('b'.repeat(64),'2026-03-03T00:05:00.000Z');
            if (scenario === 'consent-revoked') sqlite.exec("UPDATE balance_rules SET notify=0 WHERE connection_id='c'");
            return job;
          }) as typeof bound.first;
          return bound;
        };
        return statement;
      };
      const sent: string[] = [];
      await drainNotificationOutbox(env,1,async (_url,init) => {
        sent.push(JSON.parse(String(init?.body)).text);
        return new Response(null,{status:200});
      },()=>now);
      assert.equal(sent.length,scenario === 'same-payer-failure' ? 1 : 0,scenario);
      assert.equal(sqlite.prepare("SELECT state FROM notification_outbox WHERE alert_id='kimi-wallet'").get()?.state,
        scenario === 'same-payer-failure' ? 'sent' : undefined,scenario);
    } finally { sqlite.close(); }
  }
});

test('Vercel anomaly sends the Pacific evidence link only while the opening remains supported',async()=>{
  const now = '2026-12-09T13:00:00.000Z';
  const opened = '2026-12-09T12:00:00.000Z';
  const scope = 'team/team_notice';
  const payer = await accountKey('vercel',scope);
  const metric = 'vercel.daily_billed_cost';
  const source = 'https://vercel.com/docs/rest-api/billing/list-focus-billing-charges';
  const candidate = '12.000000000000000001';
  for (const scenario of ['valid','reclassified','revised','paused','late-peer']) {
    const {env,sqlite} = fixture('vercel');
    sqlite.limits.exprDepth=100;
    try {
      await saveNotificationChannel(env,'slack','',slack,true);
      sqlite.exec("UPDATE cost_anomaly_notification_settings SET enabled=1,vercel_connection_id='c' WHERE id=1");
      const receipt = sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,
        source_ref,focus_input_version,billing_account_key,billing_currency,charge_period_start,charge_period_end,
        reported_date,billed_cost,metric_id,grain,scope,completeness,observed_at)
        VALUES ('c',?,'vercel/2','native_focus',?,'1.3',?,'USD',?,?,?,?,?,'daily','account','complete',?)`);
      const classify = sqlite.prepare(`INSERT INTO vercel_daily_charge_provenance VALUES ('c',?,?,?,?,?)`);
      for (let index=1;index<=8;index++) {
        const date = '2026-12-0'+index;
        const {periodStart:start,periodEnd:end} = pacificDay(date);
        const key = JSON.stringify([metric,scope,'USD',start,end]);
        const amount = index !== 8 ? '1' : scenario === 'revised' ? '13' : candidate;
        receipt.run(key,source,payer,start,end,date,amount,metric,end);
        classify.run(key,end,payer,amount,index === 8 && scenario === 'reclassified' ? 'non_usage' : 'usage');
      }
      sqlite.prepare(`INSERT INTO cost_anomaly_incidents
        (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key)
        VALUES ('vercel-event','c',?,'USD','2026-12-08',?,?,'1','2026-12-08',?)`)
        .run(metric,opened,JSON.stringify({kind:'spike',expected:'1',observed:candidate}),payer);
      if (scenario === 'paused') sqlite.exec("UPDATE connections SET status='paused' WHERE id='c'");
      if (scenario === 'late-peer') {
        sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
          VALUES ('peer','vercel','Another fixture credential','connected','2026-01-01',0)`);
        const prepare=env.DB.prepare.bind(env.DB);
        let corrected=false;
        env.DB.prepare = sql => {
          if (!corrected && sql.includes('AS evidenceCurrent') && sql.includes('vercel_snapshot')) {
            corrected=true;
            sqlite.exec(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
              focus_input_version,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,billed_cost,
              metric_id,grain,scope,completeness,observed_at)
              SELECT 'peer',source_record_key,mapping_version,source_type,source_ref,focus_input_version,billing_account_key,
                billing_currency,charge_period_start,charge_period_end,reported_date,billed_cost,metric_id,grain,scope,completeness,
                '2026-12-09T12:30:00.000Z' FROM cost_records WHERE connection_id='c' AND reported_date='2026-12-08';
              INSERT INTO vercel_daily_charge_provenance
              SELECT connection_id,source_record_key,observed_at,billing_account_key,billed_cost,'non_usage'
              FROM cost_records WHERE connection_id='peer';`);
          }
          return prepare(sql);
        };
      }
      const messages:string[] = [];
      const transport:typeof fetch = async (_url,init) => {
        messages.push(JSON.parse(String(init?.body)).text);
        return new Response(null,{status:200});
      };
      await drainNotificationOutbox(env,1,transport,()=>Date.parse(now));
      const outbox = () => sqlite.prepare("SELECT state FROM notification_outbox WHERE anomaly_incident_id='vercel-event'").get();
      if (scenario === 'late-peer') {
        assert.equal(messages.length,0);
        assert.equal(outbox()?.state,'pending','an invalidated read retries before any HTTP delivery');
        await drainNotificationOutbox(env,1,transport,()=>Date.parse(now)+300_000);
      }
      assert.equal(messages.length,scenario === 'valid' ? 1 : 0,scenario);
      if (scenario === 'valid') {
        assert.match(messages[0]!,/America\/Los_Angeles/);
        assert.match(messages[0]!,/vercelDate=2026-12-08#vercel-cost-anomaly-title/);
        assert.match(messages[0]!,/incident=vercel-event#cost-anomaly-vercel-event/);
        assert.ok(!messages[0]?.includes(payer));
      }
      assert.equal(outbox()?.state,scenario === 'valid' ? 'sent' : undefined);
    } finally {sqlite.close();}
  }
});

test('Kimi monthly budget delivery uses only the bound payer and the Shanghai release cutoff',async()=>{
  const metric='moonshot.daily_billed_fee';
  const payer=await accountKey('moonshot','china/notice-organization');
  const different=await accountKey('moonshot','china/new-organization');
  const periodStart=moonshotReportingDay('2026-03-01').periodStart;
  const periodEnd=moonshotReportingDay('2026-04-01').periodStart;
  for (const fixtureCase of ['valid','missing','payer-change','paused','new-rule','correction-race','rollover','expired-lease',
    'closed-month','await-close'] as const) {
    const {env,sqlite}=fixture('moonshot');
    sqlite.limits.exprDepth=100;
    let now=Date.parse(fixtureCase==='closed-month' ? '2026-03-31T23:05:00.000Z' :
      fixtureCase==='await-close' ? '2026-03-31T16:05:00.000Z' :
      fixtureCase==='rollover' ? '2026-03-03T22:59:59.999Z' : '2026-03-03T00:30:00.000Z');
    try {
      await saveNotificationChannel(env,'slack','',slack,true);
      sqlite.prepare(`INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,
        notify,revision,source_account_key) VALUES ('c','account',?,'CNY','account','daily','10',1,'rule',?)`)
        .run(metric,fixtureCase==='new-rule' ? different : payer);
      sqlite.prepare(`INSERT INTO threshold_alerts(id,connection_id,kind,resource_id,metric_id,currency,unit,amount,limit_value,
        threshold,period_start,period_end,created_at,source_account_key)
        VALUES ('kimi-event','c','budget_threshold','account',?,'CNY','money','9999','10','10',?,?,'2026-03-02T23:00:00.000Z',?)`)
        .run(metric,periodStart,periodEnd,payer);
      sqlite.prepare(`INSERT INTO moonshot_forecast_payers(connection_id,billing_account_key,currency,observed_at)
        VALUES ('c',?,'CNY','2026-03-03T00:00:00.000Z')`).run(fixtureCase==='payer-change' ? different : payer);
      const write=sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
        billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,metric_id,grain,scope,
        completeness,observed_at) VALUES ('c',?,'moonshot/1','provider_api',
        'https://platform.kimi.com/docs/admin-api/billing-daily-bills',?,'CNY',?,?,?,?,?,'daily','account','complete',?)`);
      const days=fixtureCase==='closed-month' || fixtureCase==='await-close' ? 31 : 2;
      for (let day=1;day<=days;day++) {
        if (fixtureCase==='missing' && day===2) continue;
        const date='2026-03-'+String(day).padStart(2,'0');
        const {periodStart:start,periodEnd:end,readyAt}=moonshotReportingDay(date);
        const amount=day!==1 ? '0' : fixtureCase==='correction-race' ? '9.1' : '12.34567';
        write.run(JSON.stringify([metric,payer,date]),payer,start,end,date,amount,metric,readyAt);
      }
      if (fixtureCase==='paused') sqlite.exec("UPDATE connections SET status='paused' WHERE id='c'");
      if (fixtureCase==='rollover' || fixtureCase==='expired-lease') {
        const prepare=env.DB.prepare.bind(env.DB);
        env.DB.prepare=sql=>{
          if (sql.includes('AS evidenceCurrent')) {
            now=fixtureCase==='rollover' ? Date.parse('2026-03-03T23:00:00.000Z') : now+60_000;
          }
          return prepare(sql);
        };
      }
      if (fixtureCase==='correction-race') {
        const prepare=env.DB.prepare.bind(env.DB);
        env.DB.prepare=sql=>{
          if (sql.includes('DELETE FROM notification_outbox')) {
            sqlite.exec("UPDATE cost_records SET reported_cost='12.34567',observed_at='2026-03-03T00:15:00.000Z' WHERE reported_date='2026-03-01'");
          }
          return prepare(sql);
        };
      }
      const messages:string[]=[];
      const transport:typeof fetch=async(url,init)=>{
        assert.equal(String(url),slack);
        messages.push(JSON.parse(String(init?.body)).text);
        return new Response(null,{status:200});
      };
      await drainNotificationOutbox(env,1,transport,()=>now);
      if (fixtureCase==='await-close') {
        const state=()=>sqlite.prepare("SELECT state,attempts,due_at FROM notification_outbox WHERE threshold_alert_id='kimi-event'").get();
        const closesAt=Date.parse('2026-03-31T23:00:00.000Z');
        assert.deepEqual({...state()},{state:'pending',attempts:0,due_at:closesAt});
        assert.deepEqual(messages,[]);
        await drainNotificationOutbox(env,1,transport,()=>closesAt-1);
        assert.deepEqual(messages,[]);
        now=closesAt;
        await drainNotificationOutbox(env,1,transport,()=>now);
      }
      const delivered=fixtureCase==='valid' || fixtureCase==='closed-month' || fixtureCase==='await-close';
      assert.equal(messages.length,delivered ? 1 : 0,fixtureCase);
      const outbox=sqlite.prepare("SELECT state FROM notification_outbox WHERE threshold_alert_id='kimi-event'").get();
      assert.equal(outbox?.state,delivered ? 'sent' :
        fixtureCase==='missing' || fixtureCase==='rollover' || fixtureCase==='expired-lease' || fixtureCase==='correction-race'
          ? 'pending' : undefined,fixtureCase);
      if (delivered) {
        assert.ok(messages[0]?.includes(formatAlertValue('ja','12.34567','CNY','money')));
        assert.match(messages[0]!,/2026年3月 \(Asia\/Shanghai\)/);
        assert.match(messages[0]!,/\/dashboards\/moonshot\?connection=c&section=billing&from=2026-03-01/);
        assert.ok(!messages[0]?.includes(payer));
      }
    } finally { sqlite.close(); }
  }
});

test('Vercel budget delivery uses the current signed Pacific total and rechecks it before sending',async()=>{
  const periodStart=pacificDay('2026-03-01').periodStart;
  const periodEnd=pacificDay('2026-04-01').periodStart;
  const scope='team/team_budget_notice';
  const payer=await accountKey('vercel',scope);
  const metric='vercel.daily_billed_cost';
  const candidate='12.125000000000000001';
  for (const [scenario,expected] of [
    ['valid','16.125000000000000001'],['missing',null],['paused',null],
    ['late-below',null],['late-above','17.125000000000000001'],
    ['clock-rollover',null],['closed-month','59.125000000000000001']
  ] as const) {
    let now=Date.parse(scenario==='closed-month' ? '2026-04-01T07:05:00.000Z'
      : scenario==='clock-rollover' ? '2026-03-10T06:59:59.999Z' : '2026-03-09T08:00:00.000Z');
    const {env,sqlite}=fixture('vercel');
    sqlite.limits.exprDepth=100;
    try {
      await saveNotificationChannel(env,'slack','',slack,true);
      sqlite.prepare("INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES ('c','account',?,'USD','account','daily','10',1,'test-rule')").run(metric);
      sqlite.prepare(`INSERT INTO threshold_alerts
        (id,connection_id,kind,resource_id,metric_id,currency,unit,amount,limit_value,threshold,period_start,period_end,created_at)
        VALUES ('event','c','budget_threshold','account',?,'USD','money','19','10','10',?,?,?)`)
        .run(metric,periodStart,periodEnd,scenario==='closed-month' ? periodEnd : '2026-03-09T07:20:00.000Z');
      const receipt=sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,
        source_ref,focus_input_version,billing_account_key,billing_currency,charge_period_start,charge_period_end,
        reported_date,billed_cost,metric_id,grain,scope,completeness,observed_at)
        VALUES ('c',?,'vercel/2','native_focus',?,'1.3',?,'USD',?,?,?,?,?,'daily','account','complete',?)`);
      for (let index=1;index<=(scenario==='closed-month' ? 31 : 8);index++) {
        if (scenario==='missing' && index===2) continue;
        const date='2026-03-'+String(index).padStart(2,'0');
        const {periodStart:start,periodEnd:end}=pacificDay(date);
        receipt.run(JSON.stringify([metric,scope,'USD',start,end]),'https://vercel.com/docs/rest-api/billing/list-focus-billing-charges',
          payer,start,end,date,index===8 ? candidate : index===7 ? '-2' : index===31 ? '21' : '1',metric,end);
      }
      if (scenario==='paused') sqlite.exec("UPDATE connections SET status='paused' WHERE id='c'");
      if (scenario.startsWith('late-')) {
        sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
          VALUES ('peer','vercel','Another fixture credential','connected','2026-01-01',0)`);
        const prepare=env.DB.prepare.bind(env.DB);
        let revised=false;
        env.DB.prepare=sql=>{
          if (!revised && sql.includes('vercel_snapshot') && sql.includes('AS evidenceCurrent')) {
            revised=true;
            sqlite.prepare(`UPDATE cost_records SET billed_cost=?,observed_at='2026-03-09T07:30:00.000Z'
              WHERE connection_id='c' AND reported_date='2026-03-08'`)
              .run(scenario==='late-below' ? '4' : '13.125000000000000001');
            sqlite.exec(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
              focus_input_version,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,
              billed_cost,metric_id,grain,scope,completeness,observed_at)
              SELECT 'peer',source_record_key,mapping_version,source_type,source_ref,focus_input_version,billing_account_key,
                billing_currency,charge_period_start,charge_period_end,reported_date,billed_cost,metric_id,grain,scope,completeness,
                '2026-03-09T07:40:00.000Z' FROM cost_records WHERE connection_id='c' AND reported_date='2026-03-08'`);
          }
          return prepare(sql);
        };
      }
      if (scenario==='clock-rollover') {
        const prepare=env.DB.prepare.bind(env.DB);
        env.DB.prepare=sql=>{
          if (sql.includes('vercel_snapshot') && sql.includes('AS evidenceCurrent')) now+=2;
          return prepare(sql);
        };
      }
      const messages:string[]=[];
      const transport:typeof fetch=async(_url,init)=>{
        messages.push(JSON.parse(String(init?.body)).text);
        return new Response(null,{status:200});
      };
      const outbox=()=>sqlite.prepare("SELECT state,due_at AS dueAt FROM notification_outbox WHERE threshold_alert_id='event'").get();
      await drainNotificationOutbox(env,1,transport,()=>now);
      if (scenario.startsWith('late-') || scenario==='missing' || scenario==='clock-rollover') {
        assert.equal(messages.length,0,scenario);
        assert.deepEqual({...outbox()},{state:'pending',dueAt:now+300_000},scenario);
        if (scenario.startsWith('late-')) await drainNotificationOutbox(env,1,transport,()=>now+300_000);
      }
      assert.equal(messages.length,expected===null ? 0 : 1,scenario);
      if (expected!==null) {
        assert.ok(messages[0]?.includes(formatAlertValue('ja',expected,'USD','money')));
        assert.match(messages[0]!,/2026年3月 \(America\/Los_Angeles\)/);
        assert.match(messages[0]!,/\/dashboards\/vercel\?connection=c&section=billing&from=2026-03-01/);
        assert.ok(!messages[0]?.includes(payer));
      }
      const pending=scenario==='missing' || scenario==='clock-rollover';
      assert.equal(outbox()?.state,expected!==null ? 'sent' : pending ? 'pending' : undefined,scenario);
    } finally {sqlite.close();}
  }
});

test('Cloudflare budget delivery rechecks the saved charge after a same-payer revision', async () => {
  const now = '2026-12-02T12:00:00.000Z';
  const start = '2026-12-01T00:00:00.000Z';
  const end = '2027-01-01T00:00:00.000Z';
  const metric = 'cloudflare.daily_billed_usage_cost';
  const payer = 'b'.repeat(64);
  const cases = [
    {own:'21.000000000000000001',peer:'21.000000000000000001',expected:'21.000000000000000001'},
    {own:'4',peer:'4',expected:null},
    {own:'21',peer:'30',expected:null},
    {own:'21',peer:'21',expected:null,concurrentCorrection:'peer'},
    {own:'21',peer:'21',expected:'22',concurrentCorrection:'both'}
  ];
  for (const {own,peer,expected,concurrentCorrection} of cases) {
    const { env, sqlite } = fixture('cloudflare');
    try {
      await saveNotificationChannel(env,'slack','',slack,true);
      sqlite.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
        VALUES ('peer','cloudflare','Other fixture credentials','connected','2026-01-01',0)`);
      sqlite.prepare(`INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES ('c','account',?,'USD','account','daily','10',1,'test-rule')`).run(metric);
      sqlite.prepare(`INSERT INTO threshold_alerts
        (id,connection_id,kind,resource_id,metric_id,currency,unit,amount,limit_value,threshold,period_start,period_end,created_at)
        VALUES ('event','c','budget_threshold','account',?,'USD','money','19','10','10',?,?,'2026-12-02T07:00:00.000Z')`)
        .run(metric,start,end);
      const receipt = sqlite.prepare(`INSERT INTO cloudflare_daily_billing_receipts
        (connection_id,charge_date,observed_at,billing_account_key,charges) VALUES (?,'2026-12-01',?,?,?)`);
      const partition = (value:string) => JSON.stringify([['USD',metric,value,start,false]]);
      receipt.run('c','2026-12-02T08:00:00.000Z',payer,partition(own));
      receipt.run('peer','2026-12-02T09:00:00.000Z',payer,partition(peer));
      if (concurrentCorrection) {
        const prepare = env.DB.prepare.bind(env.DB);
        let changed = false;
        env.DB.prepare = sql => {
          if (!changed && sql.includes('JOIN budget_rules r') && sql.includes('v.resolved_at IS NULL')) {
            changed = true;
            sqlite.prepare(`UPDATE cloudflare_daily_billing_receipts SET charges=?, observed_at='2026-12-02T10:00:00.000Z'
              WHERE charge_date='2026-12-01' AND (connection_id='peer' OR ?)`)
              .run(partition(concurrentCorrection === 'both' ? '22' : '3'),Number(concurrentCorrection === 'both'));
          }
          return prepare(sql);
        };
      }
      const messages:string[] = [];
      const transport:typeof fetch = async (_url,init) => {
        messages.push(JSON.parse(String(init?.body)).text);
        return new Response(null,{status:200});
      };
      await drainNotificationOutbox(env,1,transport,()=>Date.parse(now));
      if (concurrentCorrection) {
        assert.equal(messages.length,0);
        const pending = sqlite.prepare("SELECT state,due_at AS dueAt FROM notification_outbox WHERE threshold_alert_id='event'").get();
        assert.equal(pending?.state,'pending');
        assert.equal(pending?.dueAt,Date.parse(now)+300_000);
        if (concurrentCorrection === 'both') await drainNotificationOutbox(env,1,transport,()=>Date.parse(now)+300_000);
      }
      assert.equal(messages.length,expected === null ? 0 : 1);
      if (expected !== null) {
        assert.ok(messages[0]?.includes(formatAlertValue('ja',expected,'USD','money')));
        assert.ok(!messages[0]?.includes(payer));
      }
    } finally { sqlite.close(); }
  }
});

function openAnomaly(sqlite: DatabaseSync, id: string, day: string, openedAt: string, currency = 'USD') {
  sqlite.prepare(`INSERT INTO cost_anomaly_incidents (id,connection_id,metric_id,currency,opened_day,opened_at,
    opening_assessment,recovery_threshold,last_anomaly_day) VALUES (?,'c','anthropic.daily_cost',?,?,?,?,?,?)`)
    .run(id,currency,day,openedAt,JSON.stringify(anomalyAssessment),anomalyAssessment.expected,day);
}

function recoverAnomaly(sqlite: DatabaseSync, id: string) {
  sqlite.prepare(`UPDATE cost_anomaly_incidents SET healthy_days = 2, resolved_day = '2026-12-02',
    resolved_at = '2026-12-03T12:00:00.000Z' WHERE id = ?`).run(id);
}

test('webhooks only post to the exact official URL form, do not follow redirects or consume response content', async () => {
  assert.equal(validWebhook('slack', slack), true);
  assert.equal(validWebhook('discord', discord), true);
  for (const target of [slack + '?x=y', slack + '#fragment', slack + '\n', slack.replace('https:', 'http:'),
    slack.replace('.com/', '.com:443/'), slack.replace('.com/', '.com.example/'), slack.replace('hooks.', 'name@hooks.'),
    slack.replace('/services/', '/else/../services/'), slack.replace('hooks.', 'hooks%2e'), discord]) {
    assert.equal(validWebhook('slack', target), false);
    assert.equal(await deliverWebhook('slack', target, 'fixture', () => assert.fail()), 'rejected');
  }
  for (const [kind, endpoint] of [['slack', slack], ['discord', discord]] as const) {
    let cancelled = false;
    assert.equal(await deliverWebhook(kind, endpoint, 'fixture', async (url, init) => {
      assert.equal(String(url), kind === 'slack' ? endpoint : endpoint + '?wait=true');
      assert.equal(init?.method, 'POST');
      assert.equal(init?.redirect, 'manual');
      assert.ok(init?.signal instanceof AbortSignal);
      const payload = JSON.parse(String(init?.body));
      assert.equal(payload[kind === 'slack' ? 'text' : 'content'], 'fixture');
      if (kind === 'discord') assert.deepEqual(payload.allowed_mentions, { parse: [] });
      return new Response(new ReadableStream({ cancel: () => { cancelled = true; } }));
    }), 'sent');
    assert.ok(cancelled);
  }
});

test('both webhook modes reject a redirect response without submitting to its location',async()=>{
  const calls:string[] = [];
  const here = async (url:RequestInfo|URL,init?:RequestInit) => {
    const request = new Request(url,init);
    calls.push(request.url);
    assert.equal(request.redirect,'manual');
    return new Response(null,{status:307,headers:{location:'https://redirect.example/never-reached'}});
  };
  assert.equal(await deliverWebhook('slack',slack,'fixture',here),'failed');
  assert.deepEqual(await deliverScheduledWebhook('discord',discord,'fixture',here),{state:'failed'});
  assert.deepEqual(calls,[slack,discord+'?wait=true']);
});

test('scheduled deliveries retry explicit rate limits and preserve ambiguous outcomes', async () => {
  const now = Date.parse('2026-12-02T12:00:00Z');
  const clock = () => now;
  const send = (status: number, retryAfter?: string) => deliverScheduledWebhook('discord', discord, 'fixture',
    async () => new Response(null, { status, headers: retryAfter ? { 'retry-after': retryAfter } : undefined }), clock);
  assert.deepEqual(await send(200), { state: 'sent' });
  assert.deepEqual(await send(429, '332.25'), { state: 'rate-limited', retryAfterMs: 332_250 });
  assert.deepEqual(await send(429, new Date(now + 902_000).toUTCString()), { state: 'rate-limited', retryAfterMs: 902_000 });
  assert.deepEqual(await send(429, 'invalid'), { state: 'rate-limited', retryAfterMs: 0 });
  assert.deepEqual(await send(429, '86400'), { state: 'failed' });
  assert.deepEqual(await send(408), { state: 'unconfirmed' });
  assert.deepEqual(await send(503), { state: 'unconfirmed' });
  assert.deepEqual(await send(404), { state: 'rejected' });
  assert.deepEqual(await send(400), { state: 'failed' });
  assert.deepEqual(await deliverScheduledWebhook('slack', slack, 'fixture', async () => { throw new Error('lost reply'); }),
    { state: 'unconfirmed' });
});

function queueScheduledFixture(sqlite: DatabaseSync, due: number) {
  const payload = JSON.stringify({ startDate: '2026-12-01', endDate: '2026-12-02', costStartDate: '2026-12-01',
    costEndDate: '2026-12-02', costDays: 1, costs: [], moreCosts: false, renewalStartDate: '2026-12-02',
    renewalEndDate: '2026-12-09', counts: { failures: { count: 1, atLeast: false } } });
  sqlite.prepare(`UPDATE scheduled_report_settings SET mode = 'active', time_zone = 'UTC', next_run_at = ?
    WHERE cadence = 'daily'`).run(due + 86_400_000);
  sqlite.prepare(`INSERT INTO notification_outbox
    (channel,locale,time_zone,due_at,scheduled_report_cadence,scheduled_report_period_end,scheduled_report_payload)
    VALUES ('slack','ja','UTC',?,'daily','2026-12-02',?)`).run(due,payload);
}

test('scheduled outbox respects server backoff and a lost reply is not sent again', async () => {
  const { env, sqlite } = fixture();
  try {
    await saveNotificationChannel(env, 'slack', '', slack, true);
    const start = Date.parse('2026-12-02T12:00:00Z');
    let now = start;
    queueScheduledFixture(sqlite,start);
    const current = () => sqlite.prepare('SELECT attempts,state,due_at AS dueAt FROM notification_outbox WHERE scheduled_report_cadence IS NOT NULL').get();
    let sends = 0;
    let message = '';
    const outbound: typeof fetch = async (_url,init) => {
      sends++;
      const {text} = JSON.parse(String(init?.body));
      message = text;
      if (sends === 1) return new Response(null,{status:429,headers:{'retry-after':'420.25'}});
      throw new Error('reply lost');
    };
    const clock = () => now;
    await drainNotificationOutbox(env,3,outbound,clock);
    assert.notEqual(message,t('ja','notifications.testMessage'));
    assert.ok(message.includes('https://admin.example/alerts'));
    assert.deepEqual({...current()},{attempts:1,state:'pending',dueAt:start+420_250});
    now = start+420_249;
    await drainNotificationOutbox(env,3,outbound,clock);
    assert.equal(sends,1);
    now++;
    await drainNotificationOutbox(env,3,outbound,clock);
    assert.deepEqual({...current()},{attempts:2,state:'unconfirmed',dueAt:0});
    now += 3_600_000;
    await drainNotificationOutbox(env,3,outbound,clock);
    assert.equal(sends,2);
  } finally { sqlite.close(); }
});

test('muting a schedule after its outbox claim cancels the pending HTTP send', async () => {
  const { env, sqlite } = fixture();
  try {
    await saveNotificationChannel(env,'slack','',slack,true);
    const now = Date.parse('2026-12-02T12:00:00Z');
    queueScheduledFixture(sqlite,now);
    const prepare = env.DB.prepare.bind(env.DB);
    let preflight = false;
    let sends = 0;
    env.DB.prepare = sql => {
      if (sql.includes('JOIN scheduled_report_settings s')) {
        preflight = true;
        sqlite.exec("UPDATE scheduled_report_settings SET mode='muted',revision='muted',next_run_at=NULL WHERE cadence='daily'");
      }
      return prepare(sql);
    };
    await drainNotificationOutbox(env,3,async () => { sends++; return new Response(null); },() => now);
    assert.equal(preflight,true);
    assert.equal(sends,0);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM notification_outbox').get()?.count,0);
  } finally { sqlite.close(); }
});

test('recovering a timed out scheduled lease records an unconfirmed send without reposting', async () => {
  const { env, sqlite } = fixture();
  try {
    await saveNotificationChannel(env, 'slack', '', slack, true);
    const now = Date.parse('2026-12-02T12:00:00Z');
    queueScheduledFixture(sqlite,now);
    sqlite.exec("UPDATE notification_outbox SET attempts=1,lease_token='unknown-result' WHERE scheduled_report_cadence='daily'");
    let sends = 0;
    await drainNotificationOutbox(env,3,async () => { sends++; return new Response(null); },() => now);
    assert.equal(sends,0);
    const job = sqlite.prepare('SELECT attempts,state,lease_token AS lease FROM notification_outbox').get();
    assert.deepEqual({...job},{attempts:1,state:'unconfirmed',lease:null});
  } finally { sqlite.close(); }
});

test('channel writes protect existing settings, ciphertext and pending deliveries on configuration changes', async () => {
  const { env, sqlite, revision } = fixture();
  try {
    assert.equal(await saveNotificationChannel(env, 'slack', '', discord, true), 'invalid');
    assert.equal(await saveNotificationChannel(env, 'slack', '', slack, false), 'saved');
    const original = revision();
    const encrypted = sqlite.prepare('SELECT encrypted FROM notification_channels').get()!.encrypted as string;
    assert.ok(!encrypted.includes(slack));
    await assert.rejects(decryptCredentials(env.DATA_ENCRYPTION_KEY_V1, 'slack', encrypted));
    assert.equal(await queueNotificationTest(env.DB, 'slack', original), 'conflict');
    assert.equal(await saveNotificationChannel(env, 'slack', original, '', true), 'saved');
    const enabled = revision();
    assert.notEqual(enabled, original);
    assert.equal(await queueNotificationTest(env.DB, 'slack', enabled), 'queued');
    assert.equal(await saveNotificationChannel(env, 'slack', enabled, '', true), 'saved');
    assert.equal(revision(), enabled);
    assert.equal(await saveNotificationChannel(env, 'slack', original, slack, false), 'conflict');
    assert.equal(await removeNotificationChannel(env.DB, 'slack', original), false);
    const summary = (await notificationChannels(env.DB))[0];
    assert.deepEqual(Object.keys(summary).sort(), ['blocked', 'enabled', 'kind', 'latest', 'revision']);
    assert.equal(summary.latest, 'pending');
    assert.equal(await saveNotificationChannel(env, 'slack', enabled, '', false), 'saved');
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notification_outbox').get()!.n, 0);
    assert.equal(await removeNotificationChannel(env.DB, 'slack', revision()), true);
  } finally { sqlite.close(); }
});

test('newly opened alerts atomically fan out once with the saved language and time zone', async () => {
  const { env, open, sqlite } = fixture();
  try {
    await saveNotificationChannel(env, 'slack', '', slack, true);
    await saveNotificationChannel(env, 'discord', '', discord, false);
    sqlite.exec('BEGIN');
    open('rollback');
    sqlite.exec('ROLLBACK');
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notification_outbox').get()!.n, 0);
    open('alert');
    open('repeat');
    sqlite.exec("UPDATE admin SET locale = 'en', time_zone = 'America/New_York'");
    const when = Date.parse('2026-11-29T10:00:00Z');
    let sends = 0;
    await drainNotificationOutbox(env, 3, async (url, init) => {
      sends += 1;
      assert.equal(url, slack);
      const body = JSON.parse(String(init?.body)).text;
      assert.ok(body.includes(t('ja', 'alerts.connectionFailed')));
      assert.match(body, /OpenAI/);
      assert.ok(body.includes(formatDateTime('ja', 'Asia/Tokyo', '2026-11-29T10:00:00Z') + ' (Asia/Tokyo)'));
      assert.match(body, /https:\/\/admin.example\/alerts/);
      assert.ok(!body.includes('private connection label'));
      await drainNotificationOutbox(env, 3, () => assert.fail('leased delivery was claimed twice'), () => when);
      return new Response(null, { status: 204 });
    }, () => when);
    assert.equal(sends, 1);
    assert.equal((await notificationChannels(env.DB))[0].latest, 'sent');
    sqlite.exec("UPDATE alerts SET resolved_at = '2026-11-29T11:00:00Z'");
    open('recurrence');
    await drainNotificationOutbox(env, 3, async () => new Response(null, { status: 204 }), () => when + 1);
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notification_outbox').get()!.n, 1);
  } finally { sqlite.close(); }
});

const oci = '64ba2ff2-8bd5-4601-b338-91cc89338833';
const anthropic = '2ca53f52-6ac0-4e05-b6cc-ffe0f4941541';
const missing = '702014a3-3d34-44da-8c2a-4ed5cb23add4';

function ociAnomalySettingsFixture() {
  const testData = fixture('anthropic');
  const insert = testData.sqlite.prepare(`
    INSERT INTO connections (id, provider_id, label, status, created_at, due_at)
    VALUES (?, ?, 'test connection', 'connected', '2026-01-01', 0)
  `);
  insert.run(oci, 'oci');
  insert.run(anthropic, 'anthropic');
  return testData;
}

test('OCI monitoring defaults to none and can be saved independently of notification opt-in', async () => {
  const { env: { DB: db }, sqlite } = ociAnomalySettingsFixture();
  using close = { [Symbol.dispose]: () => sqlite.close() };
  assert.deepEqual(await getCostAnomalyNotificationSettings(db), { enabled: false, ociConnectionId: null, ociDimensionDigestEnabled: false });
  assert.equal(await setCostAnomalyNotifications(db, false, oci), true);
  assert.deepEqual(await getCostAnomalyNotificationSettings(db), { enabled: false, ociConnectionId: oci, ociDimensionDigestEnabled: false });
  assert.equal(await setCostAnomalyNotifications(db, false, oci), true);
  await setCostAnomalyNotifications(db, true);
  assert.deepEqual(await getCostAnomalyNotificationSettings(db), { enabled: true, ociConnectionId: oci, ociDimensionDigestEnabled: false });
  assert.equal(await setCostAnomalyNotifications(db, true, null), true);
  assert.deepEqual(await getCostAnomalyNotificationSettings(db), { enabled: true, ociConnectionId: null, ociDimensionDigestEnabled: false });
});

test('a missing or non-OCI selection leaves notification preferences and the selected connection intact', async () => {
  const { env: { DB: db }, sqlite } = ociAnomalySettingsFixture();
  using close = { [Symbol.dispose]: () => sqlite.close() };
  assert.equal(await setCostAnomalyNotifications(db, false, oci), true);
  for (const id of [anthropic, missing]) {
    assert.equal(await setCostAnomalyNotifications(db, true, id, true), false);
    assert.deepEqual(await getCostAnomalyNotificationSettings(db), { enabled: false, ociConnectionId: oci, ociDimensionDigestEnabled: false });
  }
});

test('deleting the monitored connection clears the selection and preserves both opt-ins', async () => {
  const { env: { DB: db }, sqlite } = ociAnomalySettingsFixture();
  using close = { [Symbol.dispose]: () => sqlite.close() };
  assert.equal(await setCostAnomalyNotifications(db, true, oci, true), true);
  sqlite.prepare('DELETE FROM connections WHERE id = ?').run(oci);
  assert.deepEqual(await getCostAnomalyNotificationSettings(db), { enabled: true, ociConnectionId: null, ociDimensionDigestEnabled: true });
});

test('anomaly opt-in sends fresh incidents once through both existing channels without using the test slot', async () => {
  const {env,sqlite,revision} = fixture('anthropic');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  assert.equal(await saveNotificationChannel(env,'slack','',slack,true),'saved');
  assert.equal(await saveNotificationChannel(env,'discord','',discord,true),'saved');
  assert.deepEqual(await getCostAnomalyNotificationSettings(env.DB),{enabled:false,ociConnectionId:null,ociDimensionDigestEnabled:false});
  openAnomaly(sqlite,'old','2026-11-28','2026-11-29T10:00:00.000Z');
  await setCostAnomalyNotifications(env.DB,true);
  assert.deepEqual(await getCostAnomalyNotificationSettings(env.DB),{enabled:true,ociConnectionId:null,ociDimensionDigestEnabled:false});
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM notification_outbox').get()?.n,0);
  recoverAnomaly(sqlite,'old');

  const openedAt = '2026-11-30T10:00:00.000Z';
  const when = Date.parse(openedAt);
  openAnomaly(sqlite,'incident','2026-11-29',openedAt);
  sqlite.exec("UPDATE cost_anomaly_incidents SET acknowledged_at = opened_at, last_anomaly_day = '2026-11-30' WHERE id = 'incident'");
  assert.deepEqual(sqlite.prepare('SELECT anomaly_incident_id FROM notification_outbox ORDER BY channel').all().map(row=>row.anomaly_incident_id),['incident','incident']);
  assert.ok(sqlite.prepare('SELECT last_test_at FROM notification_channels').all().every(row=>row.last_test_at === null));
  assert.throws(()=>sqlite.exec(`INSERT INTO notification_outbox (channel,anomaly_incident_id,locale,time_zone,due_at)
    VALUES ('slack','incident','ja','UTC',0)`),/UNIQUE constraint failed/i);
  assert.throws(()=>sqlite.exec(`INSERT INTO notification_outbox (channel,alert_id,anomaly_incident_id,locale,time_zone,due_at)
    VALUES ('slack','alert','incident','ja','UTC',0)`),/CHECK constraint failed/i);
  assert.equal(await queueNotificationTest(env.DB,'slack',revision(),when),'queued');
  sqlite.exec("UPDATE admin SET locale = 'en', time_zone = 'America/New_York'");

  const messages = new Map<string,string[]>();
  await drainNotificationOutbox(env,3,async (url,init)=>{
    const payload = JSON.parse(String(init?.body));
    const endpoint = String(url);
    messages.set(endpoint,[...messages.get(endpoint) ?? [],payload.text ?? payload.content]);
    return new Response(null,{status:204});
  },()=>when);
  const message = messages.get(discord + '?wait=true')?.[0];
  assert.ok(message);
  assert.deepEqual(messages.get(slack),[message,t('ja','notifications.testMessage')]);
  for (const line of [t('ja','anomaly.title'),t('ja','anomaly.spike'),'Anthropic',
    t('ja','anomaly.expected') + ' · ' + formatAlertValue('ja',anomalyAssessment.expected,'USD','money'),
    t('ja','anomaly.observed') + ' · ' + formatAlertValue('ja',anomalyAssessment.observed,'USD','money'),
    formatCalendarDate('ja','2026-11-29') + ' (UTC)',
    'https://admin.example/costs?incident=incident#cost-anomaly-incident']) assert.ok(message.includes(line));
  assert.ok(!message.includes('private connection label'));
  await drainNotificationOutbox(env,3,()=>assert.fail('incident enqueued again'),()=>when);
});

test('Moonshot anomaly delivery labels the Shanghai reporting day on Slack and Discord', async () => {
  const {env,sqlite} = fixture('moonshot');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  assert.equal(await saveNotificationChannel(env,'slack','',slack,true),'saved');
  assert.equal(await saveNotificationChannel(env,'discord','',discord,true),'saved');
  await setCostAnomalyNotifications(env.DB,true);
  const day = '2026-11-30';
  const openedAt = day + 'T23:00:00.000Z';
  sqlite.prepare(`INSERT INTO cost_anomaly_incidents (id,connection_id,metric_id,currency,opened_day,opened_at,
    opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key)
    VALUES ('moonshot-incident','c','moonshot.daily_billed_fee','CNY',?,?,?,?,?,'fixture-payer')`)
    .run(day,openedAt,JSON.stringify(anomalyAssessment),anomalyAssessment.expected,day);

  const messages: string[] = [];
  await drainNotificationOutbox(env,3,async (_url,init) => {
    const payload = JSON.parse(String(init?.body));
    messages.push(payload.text ?? payload.content);
    return new Response(null,{status:204});
  },() => Date.parse(openedAt));
  assert.equal(messages.length,2);
  for (const message of messages) {
    assert.ok(message.includes(`${formatCalendarDate('ja',day)} (Asia/Shanghai)`));
  }
});

test('Vercel product notices recheck the usage partition, consent and the delivery lease',async()=>{
  const now='2026-12-09T13:00:00.000Z';
  const opened='2026-12-09T12:00:00.000Z';
  const date='2026-12-08';
  const resource='team/team_product_notice';
  const payer=await accountKey('vercel',resource);
  const metric='vercel.daily_billed_cost';
  const source='https://vercel.com/docs/rest-api/billing/list-focus-billing-charges';
  for (const scenario of ['valid','corrected','missing','missing-baseline','late-correction','expired-lease','off','long-sku']) {
    const {env,sqlite}=fixture('vercel');
    using close={[Symbol.dispose]:()=>sqlite.close()};
    sqlite.limits.exprDepth=100;
    const channel=scenario==='long-sku' ? 'discord' : 'slack';
    await saveNotificationChannel(env,channel,'',channel==='discord' ? discord : slack,true);
    sqlite.exec("UPDATE cost_anomaly_notification_settings SET enabled=1,vercel_connection_id='c',vercel_product_connection_id='c'");
    const sku=scenario==='long-sku' ? '製'.repeat(256) : 'edge/compute';
    const product='sku/'+encodeURIComponent(sku);
    const label='Edge compute';
    const days=Array.from({length:8},(_,index)=>'2026-12-0'+(index+1));
    const receipt=sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,
      source_ref,focus_input_version,billing_account_key,billing_currency,charge_period_start,charge_period_end,
      reported_date,billed_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ('c',?,'vercel/2','native_focus',?,'1.3',?,'USD',?,?,?,'10',?,'daily','account','complete',?)`);
    const provenance=sqlite.prepare("INSERT INTO vercel_daily_charge_provenance VALUES ('c',?,?,?,'10','usage')");
    const detail=sqlite.prepare(`INSERT INTO vercel_daily_cost_breakdowns
      (connection_id,source_record_key,observed_at,billing_account_key,billed_cost,products) VALUES ('c',?,?,?,'10',?)`);
    const group=(amount:string)=>JSON.stringify([
      {id:sku,label,amount},{id:'other',label:'Other',amount:amount==='6' ? '4' : '3'}
    ]);
    for (const day of days) {
      const {periodStart,periodEnd}=pacificDay(day);
      const key=JSON.stringify([metric,resource,'USD',periodStart,periodEnd]);
      receipt.run(key,source,payer,periodStart,periodEnd,day,metric,periodEnd);
      provenance.run(key,periodEnd,payer);
      if ((scenario==='missing' && day===date) || (scenario==='missing-baseline' && day===days[0])) continue;
      detail.run(key,periodEnd,payer,day===date ? group(scenario==='corrected' ? '7' : '6')
        : JSON.stringify([{id:'other',label:'Other',amount:'10'}]));
    }
    const assessment=evaluateDailyCostAnomaly({date,currency:'USD',minimumAbsoluteIncrease:'1',minimumRelativeIncreaseBps:5_000,
      samples:days.map(day=>({date:day,amount:day===date ? '6' : '0'}))});
    assert.equal(assessment.kind,'new_spend');
    sqlite.prepare(`INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,
      opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key,vercel_product_id,vercel_product_label,
      vercel_product_last_day,vercel_product_last_receipt_at,vercel_product_last_connection_id,vercel_product_generation)
      VALUES ('sku-notice','c',?,'USD',?,?,?,'0',?,?,?,?,?,?,'c',0)`)
      .run(metric+'/'+payer+'/'+product,date,opened,JSON.stringify(assessment),date,payer,product,label,date,opened);
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notification_outbox').get()?.n,0);
    sqlite.prepare(`INSERT INTO notification_outbox(channel,anomaly_incident_id,locale,time_zone,due_at)
      VALUES (?,'sku-notice','ja','UTC',?)`).run(channel,Date.parse(opened));
    if (scenario==='off') sqlite.exec("UPDATE cost_anomaly_notification_settings SET vercel_product_connection_id=NULL");
    let clock=Date.parse(now);
    if (scenario==='late-correction' || scenario==='expired-lease') {
      const prepare=env.DB.prepare.bind(env.DB);
      let changed=false;
      env.DB.prepare=sql=>{
        if (!changed && sql.includes('AS evidenceCurrent') && sql.includes('vercel_product_id')) {
          changed=true;
          if (scenario==='expired-lease') clock+=10*60_000;
          else sqlite.prepare('UPDATE vercel_daily_cost_breakdowns SET products=? WHERE observed_at=?')
            .run(group('7'),pacificDay(date).periodEnd);
        }
        return prepare(sql);
      };
    }
    const messages:string[]=[];
    await drainNotificationOutbox(env,1,async (_url,init)=>{
      const payload=JSON.parse(String(init?.body));
      messages.push(payload.text ?? payload.content);
      return new Response(null,{status:204});
    },()=>clock);
    if (scenario==='valid' || scenario==='long-sku') {
      assert.equal(messages.length,1,scenario);
      assert.match(messages[0]!,/Edge compute/);
      assert.match(messages[0]!,/America\/Los_Angeles/);
      assert.match(messages[0]!,/incident=sku-notice/);
      assert.ok(!messages[0]!.includes(payer));
      if (scenario==='valid') assert.ok(messages[0]!.includes('vercelProduct=sku%2Fedge%252Fcompute'));
      else assert.ok(messages[0]!.length<=2_000);
    } else {
      assert.deepEqual(messages,[],scenario);
    }
    if (scenario==='corrected' || scenario==='off') {
      assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notification_outbox').get()?.n,0);
    }
    if (scenario==='missing-baseline') {
      const pending=sqlite.prepare('SELECT state,due_at AS due FROM notification_outbox').get();
      assert.equal(pending?.state,'pending');
      const {periodStart,periodEnd}=pacificDay(days[0]!);
      const key=JSON.stringify([metric,resource,'USD',periodStart,periodEnd]);
      detail.run(key,periodEnd,payer,JSON.stringify([{id:'other',label:'Other',amount:'10'}]));
      await drainNotificationOutbox(env,1,async (_url,init)=>{
        messages.push(JSON.parse(String(init?.body)).text);
        return new Response(null,{status:204});
      },()=>Number(pending!.due)+1);
      assert.equal(messages.length,1,'restored historical proof makes the opening deliverable');
    }
  }
});

test('Kimi product notices require the selected payer, matching opening and current Shanghai evidence', async () => {
  const day = '2026-12-08';
  const received = moonshotReportingDay(day).readyAt;
  const payer = await accountKey('moonshot','china/notice-payer');
  const other = await accountKey('moonshot','china/other-payer');
  const metric = 'moonshot.daily_billed_fee';
  const source = 'https://platform.kimi.com/docs/admin-api/billing-daily-bills';
  const tags = ['valid','long-label','different-payer','inference-switch','no-confirmed-payer','missing-partition','correction','correction-at-cancel','changed-rule',
    'late-peer','expired-lease','deselected'] as const;
  for (const scenario of tags) {
    const productParts=scenario==='long-label' ? ['推'.repeat(64),'論'.repeat(64),'製'.repeat(64)] : ['tool','search','web-search'];
    const productId = 'product/'+productParts.map(encodeURIComponent).join('/');
    const label = productParts.join(' · ');
    const {env,sqlite}=fixture('moonshot');
    using close={[Symbol.dispose]:()=>sqlite.close()};
    sqlite.limits.exprDepth=100;
    await saveNotificationChannel(env,'slack','',slack,true);
    await saveNotificationChannel(env,'discord','',discord,true);
    sqlite.exec(`UPDATE cost_anomaly_notification_settings
      SET enabled=1,moonshot_connection_id='c',moonshot_product_connection_id='c' WHERE id=1`);
    const bill = sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,
      source_ref,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,
      metric_id,grain,scope,completeness,observed_at)
      VALUES ('c',?,'moonshot/1','provider_api',?,?,'CNY',?,?,?,?,?,'daily','account','complete',?)`);
    const partition = sqlite.prepare(`INSERT INTO moonshot_daily_product_receipts
      (connection_id,source_record_key,observed_at,billing_account_key,currency,reported_date,charge_period_start,charge_period_end,reported_cost,proof)
      VALUES ('c',?,?,?,'CNY',?,?,?,?,?)`);
    const days = Array.from({length:8},(_,i)=>'2026-12-0'+String(i+1));
    for (const date of days) {
      const key=JSON.stringify([metric,payer,date]);
      const amount = date!==day ? '0' : scenario==='correction' || scenario==='correction-at-cancel' ? '9.12505' : '8.12505';
      const {periodStart,periodEnd,readyAt}=moonshotReportingDay(date);
      bill.run(key,source,payer,periodStart,periodEnd,date,amount,metric,readyAt);
      if (scenario!=='missing-partition' || date!==day) {
        const products=date!==day ? [] : [{id:productId,label,amount,cash:amount,voucher:'0'}];
        partition.run(key,readyAt,payer,date,periodStart,periodEnd,amount,JSON.stringify({cash:amount,voucher:'0',products}));
      }
    }
    sqlite.prepare('INSERT INTO moonshot_forecast_payers(connection_id,billing_account_key,currency,observed_at) VALUES (\'c\',?,\'CNY\',?)')
      .run(scenario==='different-payer' ? other : payer,received);
    sqlite.prepare('INSERT INTO cost_anomaly_thresholds VALUES (?,?,?,?)')
      .run('CNY',scenario==='changed-rule' ? '12' : '2',7500,'fixture');
    const assessment = evaluateDailyCostAnomaly({date:day,currency:'CNY',minimumAbsoluteIncrease:'2',minimumRelativeIncreaseBps:7500,
      samples:days.map(date=>({date,amount:date===day ? '8.12505' : '0'}))});
    assert.equal(assessment.kind,'new_spend');
    sqlite.prepare(`INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,
      opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key,moonshot_product_id,moonshot_product_label,
      moonshot_product_last_day,moonshot_product_last_receipt_at,moonshot_product_last_connection_id,moonshot_product_generation)
      VALUES ('product-notice','c',?,'CNY',?,?,?,'0',?,?,?,?,?,?,'c',0)`)
      .run(metric+'/'+payer+'/'+productId,day,received,JSON.stringify(assessment),day,payer,productId,label,day,received);
    assert.equal(sqlite.prepare('SELECT count(*) AS count FROM notification_outbox').get()?.count,0,'product inserts use the explicit ranked enqueue');
    sqlite.prepare(`INSERT INTO notification_outbox (channel,anomaly_incident_id,locale,time_zone,due_at)
      SELECT kind,'product-notice','ja','UTC',? FROM notification_channels`).run(Date.parse(received));
    if (scenario==='deselected') sqlite.exec('UPDATE cost_anomaly_notification_settings SET moonshot_product_connection_id=NULL WHERE id=1');
    if (scenario==='inference-switch') sqlite.prepare("UPDATE connections SET collection_sources=? WHERE id='c'")
      .run(JSON.stringify([{id:'moonshot-inference-balance',status:'available'}]));
    if (scenario==='no-confirmed-payer') sqlite.exec("DELETE FROM moonshot_forecast_payers WHERE connection_id='c'");
    let checkedAt=Date.parse(received)+30_000;
    if (scenario==='correction-at-cancel') {
      const prepare=env.DB.prepare.bind(env.DB);
      env.DB.prepare=sql=>{
        if (sql.includes('DELETE FROM notification_outbox')) {
          const amount='8.12505';
          const stamp='2026-12-08T23:01:00.000Z';
          sqlite.prepare('UPDATE cost_records SET reported_cost=?,observed_at=? WHERE reported_date=?').run(amount,stamp,day);
          sqlite.prepare('UPDATE moonshot_daily_product_receipts SET reported_cost=?,observed_at=?,proof=? WHERE reported_date=?')
            .run(amount,stamp,JSON.stringify({cash:amount,voucher:'0',products:[{id:productId,label,amount,cash:amount,voucher:'0'}]}),day);
        }
        return prepare(sql);
      };
    }
    if (scenario==='late-peer' || scenario==='expired-lease') {
      const prepare=env.DB.prepare.bind(env.DB);
      let changed=false;
      env.DB.prepare=sql=>{
        if (!changed && sql.includes('AS evidenceCurrent') && sql.includes('moonshot_product_id')) {
          changed=true;
          if (scenario==='expired-lease') checkedAt+=60_000;
          else {
            sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
              VALUES ('peer','moonshot','Synthetic peer','connected','2026-01-01',0);
              INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
                billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,
                metric_id,grain,scope,completeness,observed_at)
              SELECT 'peer',source_record_key,mapping_version,source_type,source_ref,billing_account_key,billing_currency,
                charge_period_start,charge_period_end,reported_date,'10',metric_id,grain,scope,completeness,
                '2026-12-08T23:01:00.000Z' FROM cost_records WHERE connection_id='c' AND reported_date='2026-12-08'`);
          }
        }
        return prepare(sql);
      };
    }
    const messages=new Map<string,string>();
    const delivered=scenario==='valid' || scenario==='long-label';
    await drainNotificationOutbox(env,delivered ? 3 : 1,async (url,init)=>{
      const payload=JSON.parse(String(init?.body));
      messages.set(String(url),payload.text ?? payload.content);
      return new Response(null,{status:204});
    },()=>checkedAt);
    assert.equal(messages.size,delivered ? 2 : 0,scenario);
    for (const [endpoint,message] of messages) {
      assert.ok(message.includes(label));
      assert.ok(message.includes(formatAlertValue('ja','8.12505','CNY','money')));
      assert.ok(message.includes(formatCalendarDate('ja',day)+' (Asia/Shanghai)'));
      if (scenario==='long-label' && endpoint.startsWith(discord)) {
        assert.ok(message.length<=2000);
        assert.match(message,/incident=product-notice#cost-anomaly-product-notice/);
        assert.doesNotMatch(message,/moonshotProduct=/);
      } else {
        assert.match(message,/moonshotDate=2026-12-08/);
        assert.ok(message.includes('moonshotProduct='+encodeURIComponent(productId)));
      }
      assert.ok(!message.includes(payer));
    }
    if (scenario==='late-peer' || scenario==='expired-lease' || scenario==='missing-partition' ||
      scenario==='correction-at-cancel') {
      assert.ok(sqlite.prepare("SELECT 1 FROM notification_outbox WHERE state='pending' AND attempts=1 AND lease_token IS NULL").get(),scenario);
    }
  }
});

test('Cloudflare zone anomaly delivery identifies the named zone and links to its incident', async () => {
  const {env,sqlite} = fixture('cloudflare');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  await saveNotificationChannel(env,'slack','',slack,true);
  await saveNotificationChannel(env,'discord','',discord,true);
  const zoneId = 'f'.repeat(32);
  const label = 'edge.example <!channel>';
  const openedAt = '2026-11-30T10:00:00.000Z';
  const when = Date.parse(openedAt);
  const saveIncident = sqlite.prepare(`INSERT INTO cost_anomaly_incidents
    (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,
      billing_account_key,cloudflare_zone_id,cloudflare_zone_label,cloudflare_zone_last_day,cloudflare_zone_context,
      cloudflare_zone_receipt_at)
    VALUES (?,'c',?,'USD','2026-11-29',?,?,?,'2026-11-29','private-payer',?,?,'2026-11-29',?,?)`);
  const saveDelivery = sqlite.prepare(`INSERT INTO notification_outbox (channel,anomaly_incident_id,locale,time_zone,due_at)
    SELECT kind,?,'ja','Asia/Tokyo',? FROM notification_channels`);
  const open = (id:string,resourceId:string,name:string) => {
    saveIncident.run(id,'cloudflare.daily_zone_billed_usage_cost/' + resourceId,openedAt,JSON.stringify(anomalyAssessment),
      anomalyAssessment.expected,resourceId,name,JSON.stringify(['c',0,'2026-01-01',openedAt]),openedAt);
    saveDelivery.run(id,when);
  };
  open('zone-incident',zoneId,label);

  const messages = new Map<string,string>();
  const send:typeof fetch = async (url,init) => {
    const payload = JSON.parse(String(init?.body));
    messages.set(String(url),payload.text ?? payload.content);
    return new Response(null,{status:204});
  };
  await drainNotificationOutbox(env,3,send,()=>when);
  assert.equal(messages.size,2);
  for (const [endpoint, expectedLabel] of [[slack,'edge.example &lt;!channel&gt;'],[discord + '?wait=true',label]] as const) {
    const message = messages.get(endpoint);
    assert.ok(message);
    assert.ok(message.split('\n').includes(t('ja','costChanges.cloudflareZone') + ' · ' + expectedLabel));
    assert.ok(message.includes('https://admin.example/costs?incident=zone-incident#cost-anomaly-zone-incident'));
    assert.doesNotMatch(message,new RegExp(`private-payer|${zoneId}|cloudflare\\.daily_`));
  }

  messages.clear();
  const unnamed = 'e'.repeat(32);
  open('unnamed-zone',unnamed,unnamed);
  await drainNotificationOutbox(env,3,send,()=>when);
  assert.equal(messages.size,2);
  for (const message of messages.values()) {
    assert.ok(message.split('\n').includes(t('ja','costChanges.cloudflareZone')));
    assert.ok(message.includes('https://admin.example/costs?incident=unnamed-zone#cost-anomaly-unnamed-zone'));
    assert.ok(!message.includes(unnamed));
  }
});

test('a transient database failure before sending an anomaly releases the lease for a safe retry', async () => {
  for (const queryMarker of ['AS anomalyKind','JOIN cost_anomaly_incidents i ON i.id=o.anomaly_incident_id']) {
    const {env,sqlite} = fixture('anthropic');
    using close = {[Symbol.dispose]:() => sqlite.close()};
    await saveNotificationChannel(env,'slack','',slack,true);
    await setCostAnomalyNotifications(env.DB,true);
    const openedAt = '2026-11-30T10:00:00.000Z';
    const now = Date.parse(openedAt);
    openAnomaly(sqlite,'retry-read','2026-11-29',openedAt);
    const prepare = env.DB.prepare.bind(env.DB);
    let blocked = false;
    env.DB.prepare = sql => {
      if (!blocked && sql.includes(queryMarker)) {
        blocked = true;
        throw new Error('temporary D1 read failure');
      }
      return prepare(sql);
    };
    let sends = 0;
    const send:typeof fetch = async () => { sends++; return new Response(null,{status:204}); };
    const state = () => sqlite.prepare('SELECT state,attempts,lease_token AS lease,due_at AS dueAt FROM notification_outbox').get();
    await drainNotificationOutbox(env,3,send,()=>now);
    assert.equal(blocked,true);
    assert.equal(sends,0);
    assert.deepEqual({...state()},{state:'pending',attempts:1,lease:null,dueAt:now+300_000});
    await drainNotificationOutbox(env,3,send,()=>now+300_000);
    assert.equal(sends,1);
    assert.deepEqual({...state()},{state:'sent',attempts:2,lease:null,dueAt:0});
  }
});

test('anomaly notifications preserve ambiguous deliveries and only retry explicit rate limits', async () => {
  const {env,sqlite} = fixture('anthropic');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  await saveNotificationChannel(env,'slack','',slack,true);
  await setCostAnomalyNotifications(env.DB,true);
  const date = '2026-11-30T10:00:00.000Z';
  const now = Date.parse(date);
  openAnomaly(sqlite,'lost','2026-11-29',date,'USD');
  const sent:string[] = [];
  const send:typeof fetch = async (_url,init) => {
    const body = String(JSON.parse(String(init?.body)).text);
    const id = /incident=([a-z-]+)/.exec(body)?.[1];
    sent.push(id ?? 'missing incident');
    if (id === 'lost') throw new TypeError('response lost after submission');
    return new Response(null,{status:429,headers:{'Retry-After':'900'}});
  };
  const state = () => sqlite.prepare(`SELECT anomaly_incident_id AS id,state,attempts,due_at AS dueAt
    FROM notification_outbox o ORDER BY o.id`).all().map(row=>({...row}));
  await drainNotificationOutbox(env,3,send,()=>now);
  assert.deepEqual(state(),[{id:'lost',state:'unconfirmed',attempts:1,dueAt:0}]);

  openAnomaly(sqlite,'stopped','2026-11-29',date,'EUR');
  openAnomaly(sqlite,'rate-limited','2026-11-29',date,'CAD');
  sqlite.exec("UPDATE notification_outbox SET attempts=1,lease_token='expired' WHERE anomaly_incident_id='stopped'");
  await drainNotificationOutbox(env,3,send,()=>now);
  assert.deepEqual(sent,['lost','rate-limited']);
  assert.deepEqual(state(),[
    {id:'stopped',state:'unconfirmed',attempts:1,dueAt:now},
    {id:'rate-limited',state:'pending',attempts:1,dueAt:now+900_000}
  ]);
  await drainNotificationOutbox(env,3,async () => new Response(null,{status:204}),()=>now+900_000);
  assert.deepEqual(state().map(row=>[row.state,row.attempts]),[['sent',2]]);
});

test('anomaly recovery and opt-out cancel only pending anomaly deliveries', async () => {
  const {env,open,sqlite,revision} = fixture('anthropic');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  assert.equal(await saveNotificationChannel(env,'slack','',slack,true),'saved');
  open('existing-alert');
  assert.equal(await queueNotificationTest(env.DB,'slack',revision(),10),'queued');
  await setCostAnomalyNotifications(env.DB,true);
  openAnomaly(sqlite,'recovered','2026-11-28','2026-11-29T10:00:00.000Z');
  openAnomaly(sqlite,'disabled','2026-11-29','2026-11-30T10:00:00.000Z','EUR');
  const pending = () => sqlite.prepare("SELECT anomaly_incident_id FROM notification_outbox WHERE state = 'pending' ORDER BY id")
    .all().map(row=>row.anomaly_incident_id);
  assert.deepEqual(pending(),[null,null,'recovered','disabled']);
  recoverAnomaly(sqlite,'recovered');
  assert.deepEqual(pending(),[null,null,'disabled']);
  await setCostAnomalyNotifications(env.DB,false);
  assert.deepEqual(await getCostAnomalyNotificationSettings(env.DB),{enabled:false,ociConnectionId:null,ociDimensionDigestEnabled:false});
  assert.deepEqual(pending(),[null,null]);
  await setCostAnomalyNotifications(env.DB,true);
  assert.deepEqual(pending(),[null,null]);
});

test('the OpenAI delivery uses native cost evidence and skips an unselected connection', async () => {
  const {env,sqlite} = fixture('openai');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  const connection = '10000000-0000-4000-8000-000000000003';
  sqlite.prepare(`UPDATE connections SET id=? WHERE id='c'`).run(connection);
  sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES ('other','openai','Other','connected','2026-01-01',0)`);
  sqlite.prepare('UPDATE cost_anomaly_notification_settings SET openai_connection_id=? WHERE id=1').run(connection);
  await saveNotificationChannel(env,'slack','',slack,true);
  await setCostAnomalyNotifications(env.DB,true);
  const opened = '2026-12-04T12:00:00.000Z';
  const put = sqlite.prepare(`INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,
    opening_assessment,recovery_threshold,last_anomaly_day) VALUES (?,?,'openai.daily_cost','EUR','2026-12-02',?,?,'0.1250000001','2026-12-02')`);
  put.run('sent',connection,opened,JSON.stringify(anomalyAssessment));
  put.run('unselected','other',opened,JSON.stringify(anomalyAssessment));
  const sent: string[] = [];
  await drainNotificationOutbox(env,3,async (_url,init) => {
    sent.push(String(JSON.parse(String(init?.body)).text));
    return new Response(null,{status:204});
  },()=>Date.parse(opened));
  assert.equal(sent.length,1);
  assert.ok(sent[0].includes(formatAlertValue('ja',anomalyAssessment.observed,'EUR','money')));
  assert.ok(sent[0].includes('https://admin.example/costs/openai-review?connectionId='+connection+'&date=2026-12-02#openai-cost-anomaly-title'));
  assert.ok(sent[0].includes('https://admin.example/costs?incident=sent#cost-anomaly-sent'));
});

function openOciDimension(sqlite: DatabaseSync, id: string, {
  connection = oci, tenancy = 'private tenancy', currency = 'USD', day = '2026-11-29'
} = {}) {
  sqlite.prepare(`
    INSERT INTO oci_cost_dimension_incidents (id, connection_id, billing_account_key, currency, scope_kind, resource_id,
      resource_label, source_record_key, receipt_observed_at, opened_day, opened_at, opening_assessment, recovery_threshold,
      last_anomaly_day, last_assessed_day, last_assessed_connection_id, last_assessed_generation)
    VALUES (?1, ?2, ?3, ?4, 'service', 'service/' || ?1, 'private resource label', 'private source key',
      '2026-11-30T10:00:00.000Z', ?5, '2026-11-30T10:00:00.000Z', ?6, ?7, ?5, ?5, ?2, 0)
  `).run(id, connection, tenancy, currency, day, JSON.stringify(anomalyAssessment), anomalyAssessment.expected);
}

function recoverOciDimension(sqlite: DatabaseSync, id: string) {
  sqlite.prepare(`UPDATE oci_cost_dimension_incidents SET healthy_days = 2, last_assessed_day = '2026-12-02',
    resolved_day = '2026-12-02', resolved_at = '2026-12-03T12:00:00.000Z' WHERE id = ?`).run(id);
}

test('OCI dimension digests require both opt-ins and the selected connection', async () => {
  const { env, sqlite } = ociAnomalySettingsFixture();
  using close = { [Symbol.dispose]: () => sqlite.close() };
  await saveNotificationChannel(env, 'slack', '', slack, true);
  await saveNotificationChannel(env, 'discord', '', discord, false);
  const queue = async (id: string) => (await ociDimensionDigestWrite(env.DB, id).run()).meta.changes;
  assert.deepEqual(await getCostAnomalyNotificationSettings(env.DB), {
    enabled: false, ociConnectionId: null, ociDimensionDigestEnabled: false
  });
  assert.equal(await setCostAnomalyNotifications(env.DB, true, oci), true);
  openOciDimension(sqlite, 'default-off', { day: '2026-11-27' });
  assert.equal(await queue('default-off'), 0);
  assert.equal(await setCostAnomalyNotifications(env.DB, false, undefined, true), true);
  openOciDimension(sqlite, 'global-off', { day: '2026-11-28' });
  assert.equal(await queue('global-off'), 0);
  assert.equal(await setCostAnomalyNotifications(env.DB, true, null), true);
  assert.deepEqual(await getCostAnomalyNotificationSettings(env.DB), {
    enabled: true, ociConnectionId: null, ociDimensionDigestEnabled: true
  });
  openOciDimension(sqlite, 'unselected');
  assert.equal(await queue('unselected'), 0);
  sqlite.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES (?,'oci','private alternate connection','connected','2026-01-01',0)`).run(missing);
  assert.equal(await setCostAnomalyNotifications(env.DB, true, missing), true);
  assert.equal(await queue('unselected'), 0);
  assert.equal(await setCostAnomalyNotifications(env.DB, true, oci), true);
  assert.equal(await queue('absent'), 0);
  openOciDimension(sqlite, 'selected');
  assert.equal(await queue('selected'), 1);
  assert.deepEqual(sqlite.prepare(`SELECT channel FROM notification_outbox`).all().map(row => row.channel), ['slack']);
});

test('OCI dimension digest coalesces by UTC day, currency and tenancy across delivery and compaction', async () => {
  const { env, sqlite, revision } = ociAnomalySettingsFixture();
  using close = { [Symbol.dispose]: () => sqlite.close() };
  await saveNotificationChannel(env, 'slack', '', slack, true);
  await saveNotificationChannel(env, 'discord', '', discord, true);
  await setCostAnomalyNotifications(env.DB, true, oci, true);
  const queue = async (id: string) => (await ociDimensionDigestWrite(env.DB, id).run()).meta.changes;
  const now = Date.parse('2026-11-30T10:00:00.000Z');
  sqlite.exec('BEGIN');
  openOciDimension(sqlite, 'rollback');
  assert.equal(await queue('rollback'), 2);
  sqlite.exec('ROLLBACK');
  openOciDimension(sqlite, 'anchor');
  openOciDimension(sqlite, 'sibling');
  assert.equal(await queue('anchor'), 2);
  assert.equal(await queue('sibling'), 0);
  assert.throws(() => sqlite.exec(`INSERT INTO notification_outbox (channel, oci_dimension_incident_id, locale, time_zone, due_at)
    VALUES ('slack', 'sibling', 'ja', 'UTC', 0)`), /UNIQUE constraint failed/i);
  assert.throws(() => sqlite.exec(`INSERT INTO notification_outbox (channel, alert_id, oci_dimension_incident_id, locale, time_zone, due_at)
    VALUES ('slack', 'alert', 'anchor', 'ja', 'UTC', 0)`), /CHECK constraint failed/i);
  assert.ok(sqlite.prepare('SELECT last_test_at FROM notification_channels').all().every(row => row.last_test_at === null));
  assert.equal(await queueNotificationTest(env.DB, 'slack', revision(), now + 300_000), 'queued');
  recoverOciDimension(sqlite, 'anchor');
  sqlite.exec("UPDATE admin SET locale='en', time_zone='America/New_York'");
  const messages = new Map<string, string>();
  const send: typeof fetch = async (url, init) => {
    const payload = JSON.parse(String(init?.body));
    const endpoint = String(url);
    assert.ok(!messages.has(endpoint));
    messages.set(endpoint, payload.text ?? payload.content);
    if (endpoint.endsWith('?wait=true')) assert.deepEqual(payload.allowed_mentions, { parse: [] });
    return new Response(null, { status: 204 });
  };
  await drainNotificationOutbox(env, 3, send, () => now);
  const expected = [
    `${t('ja', 'brand.name')} · ${t('ja', 'anomaly.ociDimensionSummary', { count: 2 })}`,
    'USD', formatCalendarDate('ja', '2026-11-29') + ' (UTC)',
    'https://admin.example/costs?incident=anchor#cost-anomaly-anchor'
  ].join('\n');
  assert.deepEqual(messages, new Map([[discord + '?wait=true', expected], [slack, expected]]));
  assert.equal(await queue('sibling'), 0);
  await drainNotificationOutbox(env, 3, async () => new Response(null, { status: 204 }), () => now + 300_000);
  assert.equal(sqlite.prepare(`SELECT count(*) AS n FROM notification_outbox WHERE oci_dimension_incident_id IS NOT NULL`).get()?.n, 1);
  assert.equal(await queue('sibling'), 0);
  for (const [id, overrides] of [
    ['currency-test', { currency: 'JPY' }], ['tenancy-test', { tenancy: 'other private tenancy' }], ['day-test', { day: '2026-11-28' }]
  ] as const) {
    openOciDimension(sqlite, id, overrides);
    assert.equal(await queue(id), 2);
  }
});

test('OCI dimension digest cancels pending deliveries on group recovery, preference opt-out and selection changes', async () => {
  const { env, sqlite, revision } = ociAnomalySettingsFixture();
  using close = { [Symbol.dispose]: () => sqlite.close() };
  await saveNotificationChannel(env, 'slack', '', slack, true);
  await setCostAnomalyNotifications(env.DB, true, oci, true);
  await queueNotificationTest(env.DB, 'slack', revision());
  const pending = () => sqlite.prepare(`SELECT oci_dimension_incident_id AS id FROM notification_outbox
    WHERE state = 'pending' ORDER BY id`).all().map(row => row.id);
  for (const [idx, setting] of ['recover', 'ociDigest', 'global', 'connection'].entries()) {
    const id = `${setting}-anchor`;
    const day = `2026-11-${26 + idx}`;
    openOciDimension(sqlite, id, { day });
    await ociDimensionDigestWrite(env.DB, id).run();
    assert.deepEqual(pending(), [null, id]);
    if (setting === 'recover') {
      openOciDimension(sqlite, 'recover-sibling', { day });
      recoverOciDimension(sqlite, id);
      assert.deepEqual(pending(), [null, id]);
      recoverOciDimension(sqlite, 'recover-sibling');
    }
    if (setting === 'ociDigest') await setCostAnomalyNotifications(env.DB, true, undefined, false);
    if (setting === 'global') await setCostAnomalyNotifications(env.DB, false);
    if (setting === 'connection') await setCostAnomalyNotifications(env.DB, true, null);
    assert.deepEqual(pending(), [null]);
    await setCostAnomalyNotifications(env.DB, true, oci, true);
    await ociDimensionDigestWrite(env.DB, id).run();
    assert.deepEqual(pending(), [null]);
  }
});

test('OCI dimension digest retries use the existing lease and a disabled preference cancels a claimed retry', async () => {
  const { env, sqlite } = ociAnomalySettingsFixture();
  using close = { [Symbol.dispose]: () => sqlite.close() };
  await saveNotificationChannel(env, 'slack', '', slack, true);
  await setCostAnomalyNotifications(env.DB, true, oci, true);
  openOciDimension(sqlite, 'retry-anchor');
  await ociDimensionDigestWrite(env.DB, 'retry-anchor').run();
  const when = Date.parse('2026-11-30T10:00:00.000Z');
  const delivery = () => sqlite.prepare(`SELECT state, attempts, due_at AS dueAt, lease_token AS lease
    FROM notification_outbox WHERE oci_dimension_incident_id = 'retry-anchor'`).get();
  let sends = 0;
  const noDelivery: typeof fetch = async () => { assert.fail('digest was claimed again'); };
  await drainNotificationOutbox(env, 3, async () => {
    sends++;
    await drainNotificationOutbox(env, 3, noDelivery, () => when);
    return new Response(null, { status: 429 });
  }, () => when);
  assert.deepEqual({ ...delivery() }, { state: 'pending', attempts: 1, dueAt: when + 300_000, lease: null });
  await drainNotificationOutbox(env, 3, noDelivery, () => when + 299_999);
  await drainNotificationOutbox(env, 3, async () => {
    sends++;
    await setCostAnomalyNotifications(env.DB, true, undefined, false);
    return new Response(null, { status: 429 });
  }, () => when + 300_000);
  assert.equal(sends, 2);
  assert.equal(delivery(), undefined);
  await setCostAnomalyNotifications(env.DB, true, undefined, true);
  assert.equal((await ociDimensionDigestWrite(env.DB, 'retry-anchor').run()).meta.changes, 0);
});

test('owner tests are rate-limited and transient errors back off to a bounded terminal failure', async () => {
  const { env, sqlite, revision } = fixture();
  try {
    await saveNotificationChannel(env, 'slack', '', slack, true);
    assert.equal(await queueNotificationTest(env.DB, 'slack', revision(), 0), 'queued');
    assert.equal(await queueNotificationTest(env.DB, 'slack', revision(), 0), 'rate-limited');
    const messages: string[] = [];
    const send: typeof fetch = async (_url, init) => {
      messages.push(JSON.parse(String(init?.body)).text);
      return new Response(slack, { status: 429 });
    };
    for (const now of [0, 300_000, 1_200_000, 4_800_000]) {
      await drainNotificationOutbox(env, 3, send, () => now);
      await drainNotificationOutbox(env, 3, () => assert.fail('premature retry'), () => now + 1);
    }
    assert.deepEqual(messages, Array(4).fill(t('ja', 'notifications.testMessage')));
    const row = sqlite.prepare('SELECT * FROM notification_outbox').get()!;
    assert.equal(row.state, 'failed');
    assert.equal(row.attempts, 4);
    assert.ok(!JSON.stringify(row).includes(slack));
    assert.equal(await queueNotificationTest(env.DB, 'slack', revision(), 1), 'rate-limited');
    assert.equal(await queueNotificationTest(env.DB, 'slack', revision(), 4_800_001), 'queued');
  } finally { sqlite.close(); }
});

test('expired final leases stop retries and stale rejections leave replacement channels enabled', async () => {
  const { env, sqlite, open, revision } = fixture();
  try {
    await saveNotificationChannel(env, 'slack', '', slack, true);
    open('a');
    sqlite.exec("UPDATE notification_outbox SET attempts = 4, due_at = 1000, lease_token = 'old'");
    await drainNotificationOutbox(env, 3, () => assert.fail(), () => 1000);
    assert.equal((await notificationChannels(env.DB))[0].latest, 'unconfirmed');
    await queueNotificationTest(env.DB, 'slack', revision(), 1001);
    await drainNotificationOutbox(env, 3, async () => {
      await saveNotificationChannel(env, 'slack', revision(), slack.replace(/xxx$/, 'yyy'), true);
      return new Response(null, { status: 404 });
    }, () => 1001);
    assert.equal((await notificationChannels(env.DB))[0].enabled, 1);
    await queueNotificationTest(env.DB, 'slack', revision(), 301_001);
    await drainNotificationOutbox(env, 3, async () => new Response(slack, { status: 403 }), () => 301_001);
    const summary = (await notificationChannels(env.DB))[0];
    assert.equal(summary.blocked, 1);
    assert.equal(summary.enabled, 0);
    assert.equal(await saveNotificationChannel(env, 'slack', revision(), '', true), 'conflict');
    assert.equal(await saveNotificationChannel(env, 'slack', revision(), slack, true), 'saved');
  } finally { sqlite.close(); }
});

test('AI/ML anomaly selection and monotonic payer history survive credential and monitor changes', async()=>{
  const {sqlite,env}=fixture('aimlapi');
  try {
    const metric='aimlapi.daily_reported_model_cost',payer='a'.repeat(64),other='b'.repeat(64);
    sqlite.exec('PRAGMA foreign_keys=ON');
    assert.equal(sqlite.prepare('SELECT aimlapi_connection_id FROM cost_anomaly_notification_settings').get()?.aimlapi_connection_id,null);
    sqlite.exec("INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES ('peer','aimlapi','Peer','connected','2026-01-01',0)");
    await saveNotificationChannel(env,'slack','',slack,true);
    const open=sqlite.prepare(`INSERT INTO cost_anomaly_incidents
      (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key,aimlapi_opening_evidence)
      VALUES (?1,?2,?3,'USD',?1,'2026-12-10T00:00:00Z',?4,?5,?1,?6,?7)`);
    const insert=(date:string,connection:string,key:string,proof:string|null='[]')=>open.run(date,connection,metric,JSON.stringify(anomalyAssessment),anomalyAssessment.expected,key,proof);
    const notices=()=>sqlite.prepare('SELECT anomaly_incident_id,state FROM notification_outbox ORDER BY id').all().map(r=>[r.anomaly_incident_id,r.state]);
    sqlite.exec('UPDATE cost_anomaly_notification_settings SET enabled=1');
    insert('2026-12-01','c',payer);
    assert.deepEqual(notices(),[]);
    sqlite.exec("UPDATE cost_anomaly_notification_settings SET aimlapi_connection_id='c'");
    insert('2026-12-02','c',other);
    assert.deepEqual(notices(),[['2026-12-02','pending']]);
    assert.throws(()=>insert('2026-12-03','peer',other),/UNIQUE/);
    assert.throws(()=>sqlite.exec("UPDATE cost_anomaly_incidents SET aimlapi_opening_evidence='[1]'"),/immutable/);
    assert.throws(()=>insert('2026-12-03','peer','d'.repeat(64),'{}'),/CHECK/);
    sqlite.exec("UPDATE notification_outbox SET state='sent' WHERE anomaly_incident_id='2026-12-02'");
    insert('2026-12-04','c','d'.repeat(64));
    const pend=sqlite.prepare(`INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_billing_account_key,
      pending_day,pending_generation,pending_token,pending_at) VALUES (?,?,'USD',?,?,0,'token','2026-12-10')`);
    const consume=sqlite.prepare(`UPDATE cost_anomaly_progress SET last_assessed_day=pending_day,last_assessed_generation=pending_generation,
      last_assessed_billing_account_key=pending_billing_account_key,pending_billing_account_key=NULL,pending_day=NULL,pending_at=NULL,
      pending_generation=NULL,pending_token=NULL WHERE connection_id=?`);
    pend.run('c',metric,payer,'2026-12-08');consume.run('c');
    pend.run('peer',metric,payer,'2026-12-07');consume.run('peer');
    sqlite.exec("UPDATE cost_anomaly_progress SET pending_day='2026-12-09',pending_generation=0,pending_token='token',pending_at='2026-12-10',pending_billing_account_key='new' WHERE connection_id='c'");
    sqlite.exec("UPDATE cost_anomaly_notification_settings SET aimlapi_connection_id='peer'");
    assert.deepEqual(notices(),[['2026-12-02','sent']]);
    assert.deepEqual({...sqlite.prepare("SELECT pending_day,last_assessed_day,last_assessed_billing_account_key FROM cost_anomaly_progress WHERE connection_id='c'").get()},
      {pending_day:null,last_assessed_day:'2026-12-08',last_assessed_billing_account_key:payer});
    sqlite.exec("DELETE FROM connections WHERE id='peer'");
    assert.equal(sqlite.prepare('SELECT aimlapi_connection_id FROM cost_anomaly_notification_settings').get()?.aimlapi_connection_id,null);
    assert.deepEqual({...sqlite.prepare('SELECT * FROM aimlapi_cost_anomaly_assessed_days').get()},
      {billing_account_key:payer,last_assessed_day:'2026-12-08'});
  } finally {sqlite.close();}
});

test('AI/ML opening without a current scoped proof never leaves the outbox', async()=>{
  const {sqlite,env}=fixture('aimlapi');
  try {
    await saveNotificationChannel(env,'slack','',slack,true);
    sqlite.exec("UPDATE cost_anomaly_notification_settings SET enabled=1,aimlapi_connection_id='c'");
    sqlite.prepare(`INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,
      recovery_threshold,last_anomaly_day,billing_account_key) VALUES ('event','c','aimlapi.daily_reported_model_cost','USD',
      '2026-12-08','2026-12-09T00:00:00.000Z',?,?,'2026-12-08',?)`).run(JSON.stringify(anomalyAssessment),anomalyAssessment.expected,'a'.repeat(64));
    let calls=0;
    const transport:typeof fetch=async()=>{calls++;return new Response(null,{status:200});};
    await drainNotificationOutbox(env,1,transport,()=>Date.parse('2026-12-09T01:00:00Z'));
    assert.equal(calls,0);
    assert.equal(sqlite.prepare('SELECT state FROM notification_outbox').get(),undefined);
  } finally {sqlite.close();}
});

test('AI/ML notices require the original payer, verified UTC dates, exact amounts and full opening diagnostic', async()=>{
  const date='2026-12-08', opened='2026-12-09T00:10:00.000Z',now='2026-12-09T01:00:00.000Z';
  const payer='a'.repeat(64),metric='aimlapi.daily_reported_model_cost',candidate='12.500000000000000001';
  const day=(offset:number)=>new Date(Date.parse(date)+offset*86_400_000).toISOString().slice(0,10);
  for (const scenario of ['repeat','baseline','threshold','payer','generation','diagnostic','resolved','disabled','retention','race','rule-race','wallet-race','restored-wallet','lease-expiry','management-continuation']) {
    const {sqlite,env}=fixture('aimlapi');
    try {
      sqlite.limits.exprDepth=100;
      await saveNotificationChannel(env,'slack','',slack,true);
      sqlite.exec("UPDATE cost_anomaly_notification_settings SET enabled=1,aimlapi_connection_id='c'");
      sqlite.prepare("UPDATE connections SET last_collected_at=?,collection_sources=? WHERE id='c'").run(opened,
        JSON.stringify([{id:'aimlapi-wallet',status:'available'},{id:'aimlapi-model-charges',status:'available'}]));
      sqlite.prepare(`INSERT INTO aimlapi_wallet_forecast_receipts(connection_id,generation,billing_account_key,observed_at,collected_at,posting_date,debit_observed_at)
        VALUES ('c',0,?,?,?,?,?)`).run(payer,opened,opened,date,opened);
      sqlite.prepare(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
        VALUES ('c','account','aimlapi.wallet_balance','balance','6','money','USD','api','actual','account','complete',?)`).run(opened);
      const receipt=sqlite.prepare(`INSERT OR REPLACE INTO aimlapi_model_cost_days(connection_id,generation,billing_account_key,posting_date,observed_at,amount)
        VALUES ('c',0,?,?,?,?)`);
      const ledger=sqlite.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
        billing_currency,reported_date,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
        VALUES ('c',?,'aimlapi/2','provider_api',?,?,'USD',?,?,?,?,?,'daily','account','complete',?)`);
      const revise=(offset:number,amount:string,at=day(offset+1)+'T00:00:00.000Z')=>{
        const posted=day(offset);
        receipt.run(payer,posted,at,amount);
        ledger.run(JSON.stringify([metric,payer,posted]),'https://docs.aimlapi.com/api-references/service-endpoints/account-balance#get-account-transactions',
          payer,posted,posted+'T00:00:00.000Z',day(offset+1)+'T00:00:00.000Z',amount,metric,at);
      };
      for(let offset=-8;offset<0;offset++) revise(offset,'1');
      revise(0,candidate,opened);
      const original=await loadAimlapiOpeningEvidence(env.DB,'c',date,new Date(opened));
      assert.equal(original?.series?.assessment.kind,'spike');
      const assessment=original!.series!.assessment;
      sqlite.prepare(`INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,
        recovery_threshold,last_anomaly_day,billing_account_key,aimlapi_opening_evidence) VALUES ('event','c',?,'USD',?,?,?,?,?,?,?)`)
        .run(metric,date,opened,JSON.stringify(scenario==='diagnostic' ? {...assessment,mad:'999'} : assessment),assessment.expected!,
          date,payer,JSON.parse(original!.proof).semantic);
      const changed='2026-12-09T00:30:00.000Z';
      const setRule=()=>sqlite.exec("INSERT INTO cost_anomaly_thresholds VALUES ('USD','2',7500,'r')");
      const beforeSend=()=>sqlite.prepare("SELECT state FROM notification_outbox WHERE anomaly_incident_id='event'").get()?.state;
      assert.equal(beforeSend(),'pending');
      switch (scenario) {
        case 'repeat': revise(-7,'1',changed);revise(0,candidate,changed);break;
        case 'baseline': revise(-7,'2',changed);break; // Same median, MAD, classification, usable count and candidate.
        case 'management-continuation':
          revise(0,candidate,changed);
          sqlite.prepare("UPDATE connections SET status='pending',collection_cursor=?,collection_started_at=?").run('aiml:'+date+':'+'d'.repeat(64)+':3:s',changed);
          sqlite.prepare('UPDATE metric_current SET observed_at=?').run(changed);
          sqlite.prepare('UPDATE aimlapi_wallet_forecast_receipts SET observed_at=?,collected_at=?,debit_observed_at=?').run(changed,changed,changed);
          break;
        case 'threshold': setRule();break;
        case 'payer': sqlite.prepare('UPDATE aimlapi_wallet_forecast_receipts SET billing_account_key=?').run('b'.repeat(64));break;
        case 'generation': sqlite.exec('UPDATE connections SET generation=1; UPDATE aimlapi_wallet_forecast_receipts SET generation=1; UPDATE aimlapi_model_cost_days SET generation=1');break;
        case 'resolved': sqlite.exec("UPDATE cost_anomaly_incidents SET healthy_days=2,resolved_day='2026-12-10',resolved_at='2026-12-11T00:00:00Z'");break;
        case 'disabled': sqlite.exec('UPDATE cost_anomaly_notification_settings SET aimlapi_connection_id=NULL');break;
        case 'race':
        case 'rule-race':
        case 'wallet-race':
        case 'restored-wallet':
        case 'lease-expiry': {
          if (scenario==='restored-wallet') sqlite.exec("UPDATE connections SET status='pending'");
          const prepare=env.DB.prepare.bind(env.DB);
          let changedBetweenReads=false;
          env.DB.prepare=query=>{
            if (!changedBetweenReads && query.includes('AS openingCurrent')) {
              changedBetweenReads=true;
              if (scenario==='lease-expiry') sqlite.prepare('UPDATE notification_outbox SET due_at=?').run(Date.parse(now));
              if (scenario==='race') revise(-7,'2',changed);
              if (scenario==='rule-race') setRule();
              if (scenario==='wallet-race') sqlite.exec("UPDATE connections SET status='pending'");
              if (scenario==='restored-wallet') sqlite.exec("UPDATE connections SET status='connected'");
            }
            return prepare(query);
          };
        }
      }
      const messages:string[]=[];
      const transport:typeof fetch=async(_url,init)=>{messages.push(JSON.parse(String(init?.body)).text);return new Response(null,{status:200});};
      const deliveryTime=scenario==='retention' ? Date.parse('2027-03-01T01:00:00Z') : Date.parse(now);
      await drainNotificationOutbox(env,1,transport,()=>deliveryTime);
      if (scenario.endsWith('race') || scenario==='restored-wallet' || scenario==='lease-expiry') {
        assert.deepEqual(messages,[],scenario);
        assert.equal(beforeSend(),'pending',scenario+' retries a mutation between assessment and delivery');
        await drainNotificationOutbox(env,1,transport,()=>deliveryTime+300_000);
      }
      if (scenario==='management-continuation') {
        assert.deepEqual(messages,[]);
        assert.equal(beforeSend(),'pending','a regular management continuation defers the queued opening');
        sqlite.prepare("UPDATE connections SET status='connected',last_collected_at=?,collection_cursor=NULL,collection_started_at=NULL").run(now);
        await drainNotificationOutbox(env,1,transport,()=>deliveryTime+300_000);
        await drainNotificationOutbox(env,1,transport,()=>deliveryTime+600_000);
      }
      const sent=scenario==='management-continuation' || scenario==='repeat' || scenario==='restored-wallet' || scenario==='lease-expiry';
      assert.equal(messages.length,Number(sent),scenario);
      assert.equal(beforeSend(),sent ? 'sent' : undefined,scenario);
      if (messages[0]) {
        assert.match(messages[0],/\(UTC\)/);
        assert.match(messages[0],/aimlapiAnomalyDate=2026-12-08#aimlapi-cost-anomaly-title/);
        assert.match(messages[0],/incident=event#cost-anomaly-event/);
        assert.ok(!messages[0].includes(payer));
      }
    } finally {sqlite.close();}
  }
});

test('AI/ML model notices recheck the opening model and lease, and send only its public label and dated review link',async()=>{
  const {sqlite,env}=fixture('aimlapi');
  const date='2026-12-08',at='2026-12-09T00:10:00.000Z',now=Date.parse('2026-12-09T01:00:00.000Z');
  const payer='a'.repeat(64),metric='aimlapi.daily_reported_model_cost',label='vendor/chat',model='model/vendor%2Fchat';
  const day=(n:number)=>new Date(Date.parse(date)+n*86_400_000).toISOString().slice(0,10);
  const prepare=env.DB.prepare.bind(env.DB);
  try {
    sqlite.limits.exprDepth=100;
    await saveNotificationChannel(env,'slack','',slack,true);
    sqlite.exec("UPDATE cost_anomaly_notification_settings SET enabled=1,aimlapi_connection_id='c',aimlapi_model_connection_id='c'");
    sqlite.prepare("UPDATE connections SET last_collected_at=?,collection_sources=? WHERE id='c'").run(at,
      JSON.stringify([{id:'aimlapi-wallet',status:'available'}]));
    sqlite.prepare(`INSERT INTO aimlapi_wallet_forecast_receipts(connection_id,generation,billing_account_key,observed_at,collected_at,posting_date)
      VALUES ('c',0,?,?,?,?)`).run(payer,at,at,date);
    sqlite.prepare(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
      VALUES ('c','account','aimlapi.wallet_balance','balance','100','money','USD','api','actual','account','complete',?)`).run(at);
    const receipt=sqlite.prepare(`INSERT OR REPLACE INTO aimlapi_model_cost_days(connection_id,generation,billing_account_key,
      posting_date,observed_at,amount,model_charges) VALUES (?,0,?,?,?,'30',?)`);
    const ledger=sqlite.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,reported_date,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'aimlapi/2','provider_api',?,?,'USD',?,?,?,'30',?,'daily','account','complete',?)`);
    function revise(n:number,target:string,other:string,stamp=at,connection='c') {
      const d=day(n);
      receipt.run(connection,payer,d,stamp,JSON.stringify([['model/other',other],[model,target]]));
      ledger.run(connection,JSON.stringify([metric,payer,d]),'https://docs.aimlapi.com/api-references/service-endpoints/account-balance#get-account-transactions',
        payer,d,d+'T00:00:00.000Z',day(n+1)+'T00:00:00.000Z',metric,stamp);
    }
    for (let i=-8;i<0;i++) revise(i,'1','15');
    revise(0,'12','10');
    const samples=Array.from({length:29},(_,i)=>({date:day(i-28),amount:i===28 ? '12' : i>=20 ? '1' : null}));
    const assessment=evaluateDailyCostAnomaly({date,currency:'USD',minimumAbsoluteIncrease:'1',minimumRelativeIncreaseBps:5000,samples});
    assert.equal(assessment.kind,'spike');
    const semantic=JSON.stringify([payer,0,model,samples.map(s=>[s.date,s.amount])]);
    sqlite.prepare(`INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,
      recovery_threshold,last_anomaly_day,billing_account_key,aimlapi_model_id,aimlapi_model_label,aimlapi_model_last_day,
      aimlapi_model_last_receipt_at,aimlapi_model_last_connection_id,aimlapi_model_generation,aimlapi_model_opening_evidence)
      VALUES ('event','c',?,'USD',?,?,?,'1',?,?,?,?,?,?,'c',0,?)`)
      .run(metric+'/'+payer+'/'+model,date,at,JSON.stringify(assessment),date,payer,model,label,date,at,semantic);
    sqlite.exec("INSERT INTO notification_outbox(channel,anomaly_incident_id,locale,time_zone,due_at) VALUES ('slack','event','en','UTC',0)");
    const state=()=>sqlite.prepare("SELECT state FROM notification_outbox WHERE anomaly_incident_id='event'").get()?.state;
    const changed='2026-12-09T00:30:00.000Z';
    for (const scenario of ['other-model','baseline','peer','management','split-race','deselected','threshold','generation','provider','lease','channel']) {
      sqlite.exec('SAVEPOINT scenario');
      switch (scenario) {
        case 'other-model': revise(-8,'1','3',changed);revise(0,'12','17',changed);break;
        case 'baseline': revise(-8,'2','14',changed);break;
        case 'peer':
          sqlite.exec("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES ('peer','aimlapi','peer','connected','2026-01-01',0)");
          revise(0,'13','9','2026-12-09T02:00:00.000Z','peer');break;
        case 'threshold': sqlite.exec("INSERT INTO cost_anomaly_thresholds VALUES ('USD','2',7500,'r')");break;
        case 'generation': sqlite.exec("UPDATE connections SET generation=1; UPDATE aimlapi_wallet_forecast_receipts SET generation=1; UPDATE aimlapi_model_cost_days SET generation=1");break;
        case 'provider': sqlite.exec("UPDATE connections SET provider_id='openai'");break;
        case 'management':
          sqlite.prepare("UPDATE connections SET status='pending',collection_started_at=?,collection_cursor=?").run(at,'aiml:'+date+':'+'d'.repeat(64)+':3:s');
          break;
        default: {
          let raced=false;
          env.DB.prepare=q=>{
            if (!raced && q.includes('AS openingCurrent')) {
              raced=true;
              if (scenario==='split-race') revise(-8,'2','14',changed);
              if (scenario==='deselected') sqlite.exec('UPDATE cost_anomaly_notification_settings SET aimlapi_model_connection_id=NULL');
              if (scenario==='lease') sqlite.prepare('UPDATE notification_outbox SET due_at=?').run(now);
              if (scenario==='channel') sqlite.exec("UPDATE notification_channels SET revision='changed'");
            }
            return prepare(q);
          };
        }
      }
      const messages:string[]=[];
      const transport:typeof fetch=async (_input,init)=>{messages.push(String(init?.body));return new Response('ok');};
      await drainNotificationOutbox(env,1,transport,()=>now);
      if (['management','split-race','lease'].includes(scenario)) {
        assert.equal(messages.length,0,scenario);assert.equal(state(),'pending',scenario);
        if (scenario==='management') sqlite.exec("UPDATE connections SET status='connected',collection_started_at=NULL,collection_cursor=NULL");
        await drainNotificationOutbox(env,1,transport,()=>now+300_000);
      }
      const sent=['other-model','management','lease'].includes(scenario);
      assert.equal(messages.length,Number(sent),scenario);assert.equal(state(),sent ? 'sent' : undefined,scenario);
      if (sent) {
        assert.match(messages[0]!,/vendor\/chat/);
        const links=JSON.parse(messages[0]!).text.split('\n').filter((line:string)=>line.startsWith('https://'));
        assert.equal(links.length,1);
        const href=new URL(links[0]);
        assert.equal(href.searchParams.get('aimlapiAnomalyConnection'),'c');
        assert.equal(href.searchParams.get('aimlapiAnomalyDate'),date);
        assert.equal(href.searchParams.get('incident'),'event');
        assert.equal(href.hash,'#cost-anomaly-event');
        assert.ok(!messages[0]!.includes(payer) && !messages[0]!.includes(metric));
      }
      env.DB.prepare=prepare;sqlite.exec('ROLLBACK TO scenario; RELEASE scenario');
    }
  } finally {sqlite.close();}
});
