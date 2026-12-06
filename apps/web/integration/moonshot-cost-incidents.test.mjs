import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { encryptCredentials } from '../../../packages/core/src/security.ts';

const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
const token = () => randomBytes(32).toString('base64url');
const metric = 'moonshot.daily_billed_fee';
const setupAt = '2026-03-02T22:30:00.000Z';
const beforeRelease = '2026-03-02T22:59:59.999Z';
const release = '2026-03-02T23:00:00.000Z';
const future = Date.parse('2026-05-01T00:00:00Z');
const openedDay = '2026-03-02';
const usdSpike = '90071992547.40993';
const slack = 'https://hooks.slack.com/services/TFIXTURE/BFIXTURE/moonshot-test-endpoint';
const primary = {id:'0b100000-0000-4000-8000-000000000001',label:'Synthetic Moonshot USD',apiKey:'sk-admin-fixture-global',region:'global'};
const peer = {id:'0b100000-0000-4000-8000-000000000002',label:'Synthetic Moonshot USD peer',apiKey:'sk-admin-fixture-peer',region:'global'};
const china = {id:'0b100000-0000-4000-8000-000000000003',label:'Synthetic Moonshot CNY',apiKey:'sk-admin-fixture-china',region:'china'};

function workerFixture(entrypoint) {
  return `
    import worker from ${JSON.stringify('./' + basename(entrypoint))};
    import {AsyncLocalStorage} from 'node:async_hooks';

    const context = new AsyncLocalStorage();
    const ActualDate = Date;
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return context.getStore()?.now ?? ActualDate.now(); }
    };
    const databasesWithClock = new WeakSet();
    function useFixtureClock(db) {
      if (databasesWithClock.has(db)) return;
      const prepare = db.prepare.bind(db);
      db.prepare = sql => {
        if (/INSERT INTO issued_forecast_samples|moonshot_budget_/.test(sql)) sql = sql.replaceAll(
          "strftime('%Y-%m-%dT%H:%M:%fZ','now')",
          "(SELECT strftime('%Y-%m-%dT%H:%M:%fZ',at_ms/1000.0,'unixepoch') FROM fixture_clock)");
        sql = sql.replaceAll("date('now','-23 hours')",
          "(SELECT date(at_ms/1000.0,'unixepoch','-23 hours') FROM fixture_clock)");
        return prepare(sql);
      };
      databasesWithClock.add(db);
    }
    const clocked = name => async (event,env,ctx) => {
      useFixtureClock(env.DB);
      const now = await env.DB.prepare('SELECT at_ms FROM fixture_clock').first('at_ms');
      return context.run({db:env.DB,now}, async () => {
        const result = await worker[name](event,env,ctx);
        if (name === 'queue') {
          for (const {body} of event.messages) {
            await env.DB.prepare('INSERT INTO fixture_jobs VALUES (?,?,?)')
              .bind(body.connectionId,body.observedAt,body.historyDate ?? null).run();
          }
        }
        return result;
      });
    };
    export default {...worker,fetch:clocked('fetch'),queue:clocked('queue'),scheduled:clocked('scheduled')};

    const credentials = new Map(${JSON.stringify([primary,peer,china].map(({apiKey,id,region})=>['Bearer '+apiKey,{id,region}]))});
    const admin = '/v1/admin/organizations';
    const envelope = data => Response.json({data,has_more:false,next:null});
    globalThis.fetch = async (input,init) => {
      const request = new Request(input,init);
      const url = new URL(request.url);
      const {db} = context.getStore();
      if (request.method === 'POST' && url.href === ${JSON.stringify(slack)}) {
        const {text} = await request.json();
        await db.prepare('INSERT INTO fixture_deliveries VALUES (?)').bind(text).run();
        return new Response('ok');
      }
      const credential = credentials.get(request.headers.get('authorization'));
      if (!credential || request.method !== 'GET' || request.redirect !== 'manual' ||
        url.origin !== (credential.region === 'global' ? 'https://api.moonshot.ai' : 'https://api.moonshot.cn')) {
        throw new Error('Unexpected outbound request in Moonshot fixture');
      }
      await db.prepare('INSERT INTO fixture_requests VALUES (?,?,?)').bind(credential.id,url.pathname,url.search).run();
      if (!url.search) {
        switch (url.pathname) {
          case admin: {
            const payer = await db.prepare('SELECT organization_id FROM fixture_wallets WHERE connection_id=?')
              .bind(credential.id).first('organization_id');
            return Response.json({id:payer ?? 'fixture-org',group_id:'tier-4',auth_type:'enterprise',name:'Synthetic organization',creator_uid:'fixture'});
          }
          case admin + '/account': {
            const balance = await db.prepare('SELECT balance FROM fixture_wallets WHERE connection_id=?').bind(credential.id).first();
            if (balance?.balance === null) return Response.json({error:'Synthetic account failure'},{status:503});
            return Response.json({available_balance:balance?.balance ?? 1000125,total_consume:500000,
              total_recharge_amount:1500125,total_voucher_amount:0});
          }
          case admin + '/rate_limits': return Response.json({max_concurrency:10,max_requests_per_minute:100,
            max_token_per_minute:1000,max_token_per_day:10000});
          case admin + '/projects': return Response.json({data:[]});
        }
      }
      const end = Number(url.searchParams.get('end'));
      const date = new Date(end).toISOString().slice(0,10);
      const usage = url.pathname === admin + '/usage/completions';
      const daily = url.pathname === admin + '/billings/daily_bills';
      if (!url.searchParams.has('end') || new Date(end).getUTCHours() !== 16 ||
        url.searchParams.get('start') !== String(end-86_400_000) ||
        url.searchParams.get('limit') !== (daily ? '2' : '1000') ||
        url.searchParams.size !== (usage ? 4 : 3) || (usage && url.searchParams.get('granularity') !== '1d')) {
        throw new Error('Unexpected Moonshot reporting window');
      }
      if (usage) return envelope([]);
      if (url.pathname === admin + '/billings/product_bills') {
        const split = await db.prepare('SELECT search_units FROM fixture_products WHERE region=? AND date=?')
          .bind(credential.region,date).first();
        if (!split) return envelope([]);
        const search = split.search_units;
        const model = search === null ? 1500000 : 2000000-search;
        const products = [{product:'kimi-k2',product_type:'model',business_type:'inference',
          total_fee:model,recharge_fee:0,voucher_fee:model}];
        if (search) products.push({product:'web-search',product_type:'tool',business_type:'search',
          total_fee:search,recharge_fee:0,voucher_fee:search});
        return envelope(products);
      }
      if (!daily) throw new Error('Unexpected Moonshot Admin API route');
      const bill = await db.prepare('SELECT minor_units FROM fixture_bills WHERE region=? AND date=?').bind(credential.region,date).first();
      if (!bill || bill.minor_units === null) return envelope([]);
      // Emit a literal JSON integer to exercise exact parsing of the provider int64.
      return new Response('{"data":[{"date":'+JSON.stringify(date)+',"total_fee":'+bill.minor_units+
        ',"recharge_fee":0,"voucher_fee":'+bill.minor_units+',"model_details":[]}],"has_more":false,"next":null}',
        {headers:{'content-type':'application/json'}});
    };
  `;
}

test('Moonshot Cron evaluates organization and product incidents and monthly budgets from verified billing days', {timeout:90_000}, async () => {
  const config = JSON.parse(await readFile(built,'utf8'));
  const root = await mkdtemp(join(tmpdir(),'finopsdeck-moonshot-incidents-'));
  const bundle = join(root,'worker');
  const configPath = join(root,'wrangler.json');
  const fixture = join(bundle,'upstream-fixture.mjs');
  await cp(dirname(built),bundle,{recursive:true,filter:path=>!basename(path).startsWith('.dev.vars')});
  await writeFile(fixture,workerFixture(config.main));
  config.main = fixture;
  config.assets.directory = resolve(dirname(built),config.assets.directory);
  const setupToken = token();
  const encryptionKey = token();
  await writeFile(configPath,JSON.stringify(config));
  const server = createTestHarness({root,workers:[{
    configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:encryptionKey}
  }]});
  try {
    const base = (await server.listen()).url.origin;
    const worker = server.getWorker();
    const {DB} = await worker.getEnv();
    for (const file of (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file,migrations),'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement=>DB.prepare(statement)));
    }
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_clock (at_ms INTEGER NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_requests (connection_id TEXT NOT NULL,path TEXT NOT NULL,query TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_jobs (connection_id TEXT NOT NULL,observed_at TEXT NOT NULL,history_date TEXT)'),
      DB.prepare('CREATE TABLE fixture_deliveries (message TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_bills (region TEXT NOT NULL,date TEXT NOT NULL,minor_units TEXT,PRIMARY KEY (region,date))'),
      DB.prepare('CREATE TABLE fixture_products (region TEXT NOT NULL,date TEXT NOT NULL,search_units INTEGER,PRIMARY KEY (region,date))'),
      DB.prepare('CREATE TABLE fixture_wallets (connection_id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,balance INTEGER)'),
      DB.prepare('INSERT INTO fixture_clock VALUES (?)').bind(Date.parse(setupAt)),
      DB.prepare('INSERT INTO fx_ecb_refresh (id,next_at) VALUES (1,?)').bind(future)
    ]);
    const setBill = DB.prepare('INSERT OR REPLACE INTO fixture_bills VALUES (?,?,?)');
    const baseline = ['2026-02-23','2026-02-24','2026-02-25','2026-02-26','2026-02-27','2026-02-28','2026-03-01'];
    await DB.batch([
      ...baseline.map(date=>setBill.bind('global',date,'125001')),
      setBill.bind('global',openedDay,'9007199254740993'),
      setBill.bind('global','2026-03-03','0'),
      setBill.bind('global','2026-03-05','100001'),
      setBill.bind('global','2026-03-06','125001'),
      setBill.bind('global','2026-03-07','125001'),
      setBill.bind('global','2026-03-08','9007199254740993'),
      ...['02','03','04','05','06','07','08'].map(day=>setBill.bind('china','2026-03-'+day,'250001')),
      setBill.bind('china','2026-03-09','625005')
    ]);

    const request = (path,options) => server.fetch(new URL(path,base).href,{redirect:'manual',...options});
    const setup = await request('/setup',{method:'POST',headers:{origin:base,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'en',timeZone:'UTC',displayCurrency:'USD'})});
    assert.equal(setup.status,303);
    const cookie = setup.headers.getSetCookie().map(line=>line.split(';',1)[0]).join('; ');
    assert.match(cookie,/finopsdeck_session=/);
    await DB.prepare('UPDATE sessions SET expires_at=?').bind(future).run();
    const action = async (path,fields,status = 200) => {
      const response = await request(path,{method:'POST',
        headers:{origin:base,cookie,accept:'application/json','x-sveltekit-action':'true'},body:new URLSearchParams(fields)});
      const body = await response.text();
      assert.equal(response.status,status,path+' '+body);
      assert.equal(JSON.parse(body).type,status === 200 ? 'success' : 'failure',path+' '+body);
    };
    const browser = async path => {
      const response = await request(path,{headers:{cookie,accept:'text/html'}});
      assert.equal(response.status,200,path);
      return (await response.text()).replaceAll(/<!--[\s\S]*?-->/g,'');
    };
    for (const {id,label,apiKey,region} of [primary,peer,china]) {
      await DB.batch([
        DB.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
          VALUES (?,'moonshot',?,'connected',?,?)`).bind(id,label,setupAt,future),
        DB.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES (?,?)')
          .bind(id,await encryptCredentials(encryptionKey,id,{apiKey,region}))
      ]);
    }

    const setClock = at => DB.prepare('UPDATE fixture_clock SET at_ms=?').bind(Date.parse(at)).run();
    const runCron = async at => {
      await setClock(at);
      const result = await worker.scheduled({cron:'*/5 * * * *',scheduledTime:new Date(at)});
      assert.equal(result.outcome,'ok');
    };
    const collect = async (at,id,manual = false,expectedError = null) => {
      const due = DB.prepare('UPDATE connections SET due_at=? WHERE id=?');
      const jobs = DB.prepare(`SELECT count(*) AS total FROM fixture_jobs
        WHERE connection_id=? AND observed_at=? AND history_date IS NULL`).bind(id,at);
      const before = await jobs.first('total');
      if (manual) {
        await setClock(at);
        await action('/connections?/collect',{connectionId:id});
      } else {
        await due.bind(Date.parse(at),id).run();
        await runCron(at);
      }
      for (let attempt=0;attempt<80 && await jobs.first('total')===before;attempt++) await delay(100);
      assert.equal(await jobs.first('total'),before+1,'Routine collection finished at '+at);
      assert.deepEqual(await DB.prepare(`SELECT status,last_error,last_collected_at FROM connections WHERE id=?`).bind(id).first(),
        {status:expectedError ? 'partial' : 'connected',last_error:expectedError,last_collected_at:at});
      await due.bind(future,id).run();
    };
    const importDay = async (id,at,date) => {
      await setClock(at);
      await action('/connections/'+id+'?/history',{from:date,to:date});
      const progress = DB.prepare('SELECT status,last_error FROM connection_backfills WHERE connection_id=?').bind(id);
      let latest;
      for (let attempt=0;attempt<100;attempt++) {
        latest = await progress.first();
        if (latest?.status !== 'pending') break;
        await delay(100);
      }
      assert.deepEqual(latest,{status:'completed',last_error:null},date);
    };
    const selectConnection = id => action('/alerts/rules?/saveMoonshotAnomaly',{moonshotConnection:id});
    const rows = async (sql,...values) => (await DB.prepare(sql).bind(...values).all()).results;
    const pending = () => rows(`SELECT connection_id,currency,pending_day FROM cost_anomaly_progress
      WHERE metric_id=? AND pending_token IS NOT NULL ORDER BY connection_id`,metric);
    const incidents = () => rows(`SELECT id,connection_id,currency,opening_assessment,recovery_threshold,opened_day,
      acknowledged_at,healthy_days,resolved_day FROM cost_anomaly_incidents WHERE metric_id=? ORDER BY opened_day`,metric);
    const assessed = () => rows('SELECT currency,last_assessed_day FROM moonshot_cost_anomaly_assessed_days ORDER BY currency');
    const notices = () => rows('SELECT anomaly_incident_id AS incident,state FROM notification_outbox WHERE anomaly_incident_id IS NOT NULL ORDER BY id');
    const deliveries = async () => (await rows('SELECT message FROM fixture_deliveries ORDER BY rowid')).map(({message})=>message);
    const readCount = () => DB.prepare('SELECT count(*) AS count FROM fixture_requests').first('count');
    const bill = (id,day) => DB.prepare(`SELECT reported_cost AS amount,billing_currency AS currency,
      observed_at AS observedAt FROM cost_records WHERE connection_id=? AND metric_id=? AND reported_date=?`).bind(id,metric,day).first();
    const wallet = id => DB.prepare('SELECT currency,observed_at,latest_bill_day FROM moonshot_wallet_receipts WHERE connection_id=?').bind(id).first();

    await collect(setupAt,primary.id);
    assert.deepEqual(await bill(primary.id,'2026-03-01'),{amount:'1.25001',currency:'USD',observedAt:setupAt});
    assert.deepEqual(await pending(),[],'tracking starts disabled');
    await action('/alerts/channels?/save',{kind:'slack',revision:'',endpoint:slack,enabled:'on'});
    await action('/alerts/rules?/saveAnomaly',{notify:'on'});
    await selectConnection(primary.id);
    assert.match(await browser('/alerts/rules'),/name="moonshotConnection"/);
    await action('/alerts/rules?/saveMoonshotAnomaly',[
      ['moonshotConnection',peer.id],['moonshotConnection',primary.id]
    ],400);
    for (const date of baseline) await importDay(primary.id,'2026-03-02T22:40:00.000Z',date);
    await runCron('2026-03-02T22:45:00.000Z');
    assert.deepEqual(await pending(),[],'historical import did not schedule assessment');
    assert.deepEqual(await assessed(),[]);
    assert.deepEqual(await incidents(),[]);

    await collect(beforeRelease,primary.id);
    assert.equal(await bill(primary.id,openedDay),null);
    assert.deepEqual(await wallet(primary.id),{currency:'USD',observed_at:beforeRelease,latest_bill_day:'2026-03-01'});
    const beforeCollection = await readCount();
    await collect(release,primary.id);
    assert.deepEqual(await bill(primary.id,openedDay),{amount:usdSpike,currency:'USD',observedAt:release});
    assert.deepEqual(await wallet(primary.id),{currency:'USD',observed_at:release,latest_bill_day:openedDay});
    assert.deepEqual(await pending(),[{connection_id:primary.id,currency:'USD',pending_day:openedDay}]);
    const afterCollection = await readCount();
    assert.equal(afterCollection,beforeCollection+7,'routine collection uses the existing Admin API reads');
    await runCron('2026-03-02T23:05:00.000Z');
    const [incident,...unexpected] = await incidents();
    assert.ok(incident,'Cron assessed the Shanghai billing date on the same UTC calendar day');
    assert.deepEqual(unexpected,[]);
    assert.deepEqual([incident.connection_id,incident.currency,incident.opened_day,incident.recovery_threshold],
      [primary.id,'USD',openedDay,'1.25001']);
    const assessment = JSON.parse(incident.opening_assessment);
    assert.deepEqual([assessment.kind,assessment.observed,assessment.expected,assessment.delta,assessment.baseline.usableDays],
      ['spike',usdSpike,'1.25001','90071992546.15992',7]);
    assert.deepEqual(await assessed(),[{currency:'USD',last_assessed_day:openedDay}]);
    assert.deepEqual(await notices(),[{incident:incident.id,state:'pending'}]);

    const incidentHref = '/costs?incident='+incident.id+'#cost-anomaly-'+incident.id;
    const evidenceQuery = '/costs?moonshotAnomaly=1&moonshotConnection='+primary.id+'&moonshotDate='+openedDay;
    const evidenceHref = evidenceQuery+'#moonshot-cost-anomaly-title';
    const escapedEvidence = evidenceQuery.replaceAll('&','&amp;');
    const incidentRow = (await browser(incidentHref)).match(new RegExp('<tr\\b[^>]*id="cost-anomaly-'+incident.id+'"[^>]*>[\\s\\S]*?</tr>'))?.[0];
    const reportingDate = /datetime="2026-03-02">[^<]+<\/time>\s*·\s*Asia\/Shanghai/;
    assert.ok(incidentRow?.includes(escapedEvidence),'Costs links to the dated Moonshot evidence');
    assert.match(incidentRow,reportingDate);
    const evidence = await browser(evidenceHref);
    assert.match(evidence,/data-moonshot-cost-anomaly="assessed"/);
    assert.match(evidence,/data-moonshot-anomaly-currency="USD"/);
    assert.match(evidence,/90,071,992,547\.40993/);
    const attentionId = 'data-attention-id="anomaly:'+incident.id+'"';
    const attention = (await browser('/')).split(attentionId)[1]?.split('</li>')[0] ?? '';
    assert.ok(attention.includes(escapedEvidence),'Overview links to the same dated evidence');
    assert.match(attention,reportingDate);
    const forecast = await browser('/costs?moonshotForecastConnection='+primary.id);
    assert.match(forecast,/data-moonshot-forecast-state="ready"/);
    assert.match(forecast,/data-forecast-provider="moonshot"/);
    await runCron('2026-03-02T23:10:00.000Z');
    assert.equal(await readCount(),afterCollection,'assessment, evidence and notification use collected bills');
    assert.deepEqual(await notices(),[{incident:incident.id,state:'sent'}]);
    const [message] = await deliveries();
    assert.match(message,/Moonshot/);
    assert.match(message,/\(Asia\/Shanghai\)/);
    assert.match(message,/90,071,992,547\.40993/);
    assert.ok(message.includes(base+incidentHref));

    await action('/costs?/acknowledgeAnomaly&incident='+incident.id,{id:incident.id});
    assert.equal((await incidents())[0].acknowledged_at,'2026-03-02T23:10:00.000Z');
    assert.ok(!(await browser('/')).includes(attentionId));
    for (const date of baseline) await importDay(peer.id,'2026-03-02T23:11:00.000Z',date);
    await selectConnection(peer.id);
    await collect('2026-03-02T23:16:00.000Z',peer.id,true);
    assert.deepEqual(await bill(peer.id,openedDay),{amount:usdSpike,currency:'USD',observedAt:'2026-03-02T23:16:00.000Z'});
    assert.deepEqual(await pending(),[],'payer-day tracking also applies to the second connection');
    await runCron('2026-03-02T23:20:00.000Z');
    assert.deepEqual(await assessed(),[{currency:'USD',last_assessed_day:openedDay}]);
    assert.deepEqual((await incidents()).map(row=>row.id),[incident.id]);
    assert.equal((await deliveries()).length,1,'the same payer day cannot send again through a second credential');

    const recover = async (day,wanted) => {
      await collect(day+'T23:00:00.000Z',peer.id);
      await runCron(day+'T23:05:00.000Z');
      const current = (await incidents())[0];
      assert.deepEqual([current.healthy_days,current.resolved_day],wanted,day);
    };
    await recover('2026-03-03',[1,null]);
    const moonshotSample = () => DB.prepare(`SELECT forecast_date AS date,source,currency,captured_at AS issuedAt,
      observed_days AS days,daily_amount AS daily,month_end_amount AS forecast
      FROM issued_forecast_samples WHERE connection_id=?`).bind(peer.id).first();
    const issued = await moonshotSample();
    assert.deepEqual(issued,{date:'2026-03-04',source:'moonshot',currency:'USD',issuedAt:'2026-03-03T23:00:00.000Z',
      days:3,daily:'30023997516.21998',forecast:'930743923002.81938'});

    await runCron('2026-03-03T23:10:00.000Z');
    assert.equal((await incidents())[0].healthy_days,1);
    await collect('2026-03-04T23:00:00.000Z',peer.id);
    await runCron('2026-03-04T23:05:00.000Z');
    assert.equal((await bill(peer.id,'2026-03-04')).amount,null);
    assert.deepEqual(await moonshotSample(),issued,'the following missing bill leaves the issued estimate unchanged');
    assert.equal((await incidents())[0].resolved_day,null,'an empty report cannot complete recovery');
    await recover('2026-03-05',[1,null]);
    await setBill.bind('global','2026-03-05',null).run();
    await importDay(peer.id,'2026-03-05T23:10:00.000Z','2026-03-05');
    assert.equal((await bill(peer.id,'2026-03-05')).amount,null);
    await recover('2026-03-06',[1,null]);
    await recover('2026-03-07',[2,'2026-03-07']);
    assert.equal((await deliveries()).length,1);

    await collect('2026-03-08T23:00:00.000Z',peer.id);
    assert.deepEqual(await pending(),[{connection_id:peer.id,currency:'USD',pending_day:'2026-03-08'}]);
    await setBill.bind('global','2026-03-08','9007199254740994').run();
    await importDay(peer.id,'2026-03-08T23:02:00.000Z','2026-03-08');
    assert.deepEqual(await bill(peer.id,'2026-03-08'),{amount:'90071992547.40994',currency:'USD',observedAt:'2026-03-08T23:02:00.000Z'});
    await runCron('2026-03-08T23:05:00.000Z');
    assert.deepEqual(await assessed(),[{currency:'USD',last_assessed_day:'2026-03-07'}]);
    assert.deepEqual((await incidents()).map(row=>row.id),[incident.id],'a revised ledger receipt cannot satisfy the pending assessment');

    for (const day of ['02','03','04','05','06','07','08']) {
      await importDay(china.id,'2026-03-09T22:45:00.000Z','2026-03-'+day);
    }
    await action('/alerts/rules?/saveAnomaly',{});
    await selectConnection(china.id);
    await collect('2026-03-09T23:00:00.000Z',china.id,true);
    await runCron('2026-03-09T23:05:00.000Z');
    const [,cnIncident] = await incidents();
    assert.ok(cnIncident,'manual refresh evaluates the selected CNY organization');
    assert.deepEqual([cnIncident.connection_id,cnIncident.currency,cnIncident.opened_day,cnIncident.recovery_threshold],
      [china.id,'CNY','2026-03-09','2.50001']);
    assert.equal(JSON.parse(cnIncident.opening_assessment).observed,'6.25005');
    assert.deepEqual(await assessed(),[
      {currency:'CNY',last_assessed_day:'2026-03-09'},
      {currency:'USD',last_assessed_day:'2026-03-07'}
    ]);
    await runCron('2026-03-09T23:10:00.000Z');
    assert.deepEqual(await notices(),[{incident:incident.id,state:'sent'}]);
    assert.equal((await deliveries()).length,1,'the global notification switch stays off when selecting the CNY connection');

    await setBill.bind('china','2026-03-10','625005').run();
    await collect('2026-03-10T23:00:00.000Z',china.id);
    assert.deepEqual(await pending(),[{connection_id:china.id,currency:'CNY',pending_day:'2026-03-10'}]);
    await selectConnection(peer.id);
    assert.deepEqual(await pending(),[],'changing the monitoring connection cancels the previous candidate');
    await runCron('2026-03-10T23:05:00.000Z');
    assert.equal((await assessed()).find(row=>row.currency==='CNY').last_assessed_day,'2026-03-09');

    await setBill.bind('china','2026-04-01','0').run();
    await collect('2026-04-01T23:15:00.000Z',china.id);
    const target = (await browser('/alerts/rules'))
      .match(/name="target" value="([^"]+)"/g)?.map(field=>field.slice('name="target" value="'.length,-1))
      .map(value=>JSON.parse(value.replaceAll('&quot;','"'))).find(value=>value[0]===china.id);
    assert.deepEqual(target?.slice(0,4),[china.id,'account',metric,'CNY']);
    assert.match(target[4],/^[A-Za-z0-9_-]{43}$/);
    const readsBeforeBudget=await readCount();
    await action('/alerts/rules?/saveBudget',{target:JSON.stringify(target),revision:'',threshold:'4',notify:'on'});
    const aprilBudget = async (path = '/') => {
      const page=await browser(path);
      return page.match(new RegExp('<li\\b[^>]*data-budget-connection="'+china.id+'"[^>]*>[\\s\\S]*?</li>'))?.[0];
    };
    const budgetScope = { connection:china.id, section:'billing', currency:'CNY' };
    const monthPrefix = to => '/?'+new URLSearchParams({...budgetScope,from:'2026-04-01',to});
    const initialBudget=await aprilBudget();
    assert.match(initialBudget,/data-budget-time-zone="Asia\/Shanghai"/);
    assert.match(initialBudget,/data-budget-amount="0"/);
    assert.match(initialBudget,/data-budget-difference="4"/);
    const scopedZero = await aprilBudget(monthPrefix('2026-04-01'));
    assert.match(scopedZero,/data-budget-time-zone="Asia\/Shanghai"/);
    assert.match(scopedZero,/data-budget-actual-through="2026-04-01"/);
    assert.match(scopedZero,/data-budget-amount="0"/);
    assert.match(scopedZero,/data-budget-difference="4"/);
    await setClock('2026-04-02T23:00:00.000Z');
    const waitingBudget=await aprilBudget();
    assert.match(waitingBudget,/data-budget-state="waiting"/);
    assert.doesNotMatch(waitingBudget,/data-budget-amount=/);
    const scopedWaiting = await aprilBudget('/?'+new URLSearchParams(budgetScope));
    assert.match(scopedWaiting,/data-budget-state="waiting"/);
    assert.doesNotMatch(scopedWaiting,/data-budget-(?:amount|difference|actual-through)=/);
    assert.equal(await readCount(),readsBeforeBudget,'budget configuration and rendering only read stored bills');

    await setBill.bind('china','2026-04-02','625005').run();
    await collect('2026-04-02T23:10:00.000Z',china.id);
    const costBudget=await aprilBudget();
    assert.match(costBudget,/data-budget-state="ready"/);
    assert.match(costBudget,/data-budget-amount="6\.25005"/);
    assert.match(costBudget,/data-budget-difference="-2\.25005"/);
    const scopedCost = await aprilBudget(monthPrefix('2026-04-02'));
    assert.match(scopedCost,/data-budget-actual-through="2026-04-02"/);
    assert.match(scopedCost,/data-budget-difference="-2\.25005"/);
    const [budgetAlert] = await rows(`SELECT id,amount,threshold,currency,period_start,period_end,source_account_key
      FROM threshold_alerts WHERE connection_id=? AND kind='budget_threshold'`,china.id);
    assert.deepEqual([budgetAlert.amount,budgetAlert.threshold,budgetAlert.currency,budgetAlert.period_start,budgetAlert.period_end],
      ['6.25005','4','CNY','2026-03-31T16:00:00.000Z','2026-04-30T16:00:00.000Z']);
    assert.match(budgetAlert.source_account_key,/^[a-f0-9]{64}$/);
    const readsThroughCrossing=await readCount();
    assert.equal(readsThroughCrossing,readsBeforeBudget+7,'budget reconciliation uses the existing organization reads');
    await runCron('2026-04-02T23:15:00.000Z');
    assert.equal(await readCount(),readsThroughCrossing,'notification delivery makes no Kimi calls');
    const messages=await deliveries();
    assert.equal(messages.length,2);
    assert.match(messages[1],/Monthly budget reached/);
    assert.match(messages[1],/6\.25005/);
    assert.match(messages[1],/April 2026 \(Asia\/Shanghai\)/);
    assert.deepEqual(await rows('SELECT state FROM notification_outbox WHERE threshold_alert_id=?',budgetAlert.id),[{state:'sent'}]);
    const budgetAttention='data-attention-id="budget:'+budgetAlert.id+'"';
    assert.ok((await browser('/')).includes(budgetAttention));
    await setClock('2026-04-03T23:00:00.000Z');
    assert.ok(!(await browser('/')).includes(budgetAttention),'Overview hides the crossing once a newly published date is missing');

    const productDates=Array.from({length:12},(_,i)=>'2026-04-'+String(i+10));
    const productDay=productDates[7];
    const productId='product/tool/search/web-search';
    const setProduct=DB.prepare('INSERT INTO fixture_products VALUES (?,?,?)');
    await DB.batch(productDates.flatMap(date=>[
      setBill.bind('china',date,'2000000'),
      setProduct.bind('china',date,date===productDay ? 812505 : date===productDates[9] ? null : 0)
    ]));
    const productOptions={moonshotConnection:china.id,moonshotProductField:'1',moonshotProductEnabled:'1'};
    await action('/alerts/rules?/saveMoonshotAnomaly',productOptions,400);
    await selectConnection(china.id);
    assert.deepEqual(await DB.prepare(`SELECT moonshot_connection_id,moonshot_product_connection_id
      FROM cost_anomaly_notification_settings WHERE id=1`).first(),
      {moonshot_connection_id:china.id,moonshot_product_connection_id:null},
      'switching the reviewed connection clears existing product consent');
    await action('/alerts/rules?/saveMoonshotAnomaly',{...productOptions,moonshotProductField:'invalid'},400);
    await action('/alerts/rules?/saveMoonshotAnomaly',productOptions);
    assert.equal(await DB.prepare(`SELECT moonshot_product_connection_id FROM cost_anomaly_notification_settings WHERE id=1`)
      .first('moonshot_product_connection_id'),china.id);
    await action('/alerts/rules?/saveAnomaly',{notify:'on'});
    for (const date of productDates.slice(0,7)) {
      await importDay(china.id,productDay+'T22:30:00.000Z',date);
    }
    const productEpisodes = () => rows(`SELECT id,connection_id,currency,opened_day,last_anomaly_day,opening_assessment,
      moonshot_product_id,moonshot_product_label,moonshot_product_last_day,healthy_days,resolved_day
      FROM cost_anomaly_incidents WHERE moonshot_product_id IS NOT NULL ORDER BY opened_day`);
    assert.deepEqual(await productEpisodes(),[],'history alone opens no product episodes');
    const messagesBeforeProduct=(await deliveries()).length;
    await collect(productDay+'T23:00:00.000Z',china.id);
    const readsAfterProduct=await readCount();
    await runCron(productDay+'T23:05:00.000Z');
    const [productEpisode]=await productEpisodes();
    assert.ok(productEpisode,'a product can open while the organization total stays flat');
    assert.deepEqual([productEpisode.connection_id,productEpisode.currency,productEpisode.opened_day,productEpisode.moonshot_product_id,
      productEpisode.moonshot_product_label,productEpisode.healthy_days],
      [china.id,'CNY',productDay,productId,'tool · search · web-search',0]);
    const productAssessment=JSON.parse(productEpisode.opening_assessment);
    assert.deepEqual([productAssessment.kind,productAssessment.observed,productAssessment.expected,productAssessment.delta],
      ['new_spend','8.12505','0','8.12505']);
    assert.equal((await incidents()).filter(row=>row.opened_day===productDay).length,0,'twenty CNY is normal at account scope');
    const productHistory='/costs?incident='+productEpisode.id+'#cost-anomaly-'+productEpisode.id;
    const productEvidence='/costs?moonshotAnomaly=1&moonshotConnection='+china.id+'&moonshotDate='+productDay+
      '&moonshotProduct='+encodeURIComponent(productId)+'#moonshot-cost-anomaly-title';
    const productAttention='data-attention-id="anomaly:'+productEpisode.id+'"';
    const dashboard=await browser('/');
    assert.ok(dashboard.includes(productAttention));
    assert.ok(dashboard.includes(productEvidence.replaceAll('&','&amp;')));
    assert.ok((await browser(productHistory)).includes(productEvidence.replaceAll('&','&amp;')));
    assert.match(await browser(productEvidence),/data-moonshot-anomaly-product="product\/tool\/search\/web-search"/);
    await runCron(productDay+'T23:10:00.000Z');
    assert.equal(await readCount(),readsAfterProduct,'product assessment, evidence UI and delivery make no Kimi calls');
    const sent=await deliveries();
    assert.equal(sent.length,messagesBeforeProduct+1);
    assert.match(sent.at(-1),/tool · search · web-search/);
    assert.match(sent.at(-1),/8\.12505/);
    assert.match(sent.at(-1),/\(Asia\/Shanghai\)/);
    assert.ok(sent.at(-1).includes(base+productEvidence));
    assert.deepEqual(await rows('SELECT state FROM notification_outbox WHERE anomaly_incident_id=?',productEpisode.id),[{state:'sent'}]);
    await action('/costs?/acknowledgeAnomaly&incident='+productEpisode.id,{id:productEpisode.id});
    assert.ok(!(await browser('/')).includes(productAttention));

    for (const [index,date] of productDates.slice(8).entries()) {
      await collect(date+'T23:00:00.000Z',china.id);
      await runCron(date+'T23:05:00.000Z');
      const [current,...extra]=await productEpisodes();
      assert.equal(extra.length,0);
      if (index===1) assert.equal(current.moonshot_product_last_day,productDates[8],'an unreconciled partition leaves the episode untouched');
      else assert.equal(current.moonshot_product_last_day,date);
      assert.deepEqual([current.healthy_days,current.resolved_day],index===3 ? [2,date] : [1,null],date);
    }
    assert.equal((await deliveries()).length,messagesBeforeProduct+1);

    // A successful organization check can identify a different payer before a wallet is available.
    const balanceMetric = 'moonshot.admin_available_balance';
    const connectionPage = '/connections/'+china.id+'?view=billing';
    const providerPage = '/dashboards/moonshot?connection='+china.id+'&currency=CNY';
    const providerWallet = /<article\b(?=[^>]*data-metric-id="moonshot\.admin_available_balance")[^>]*>[\s\S]*?<\/article>/;
    const balanceRows = rows => rows.filter(row=>row.metricId===balanceMetric)
      .map(({value,currency,observedAt})=>({value,currency,observedAt}));
    const balances = async (window = {}) => {
      const query = new URLSearchParams({connectionId:china.id,...window});
      const response = await request('/api/v1/balances?'+query,{headers:{cookie}});
      assert.equal(response.status,200);
      return balanceRows((await response.json()).data);
    };
    const mcpBalances = async (window = {}) => {
      const response = await request('/mcp',{method:'POST',headers:{origin:base,cookie,
        'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_balances',
        arguments:{connectionId:china.id,metricId:balanceMetric,...window}}})});
      assert.equal(response.status,200);
      const result = await response.json();
      assert.ok(result.result?.structuredContent?.data,JSON.stringify(result));
      return balanceRows(result.result.structuredContent.data);
    };
    const overviewWallet = html => html.match(new RegExp(`<li\\b(?=[^>]*data-resource-connection="${china.id}")[^>]*>[\\s\\S]*?</li>`))?.[0] ?? '';
    const organizationHeadline = /<h2>Organization balance<\/h2>/;
    const openedAt = '2026-04-21T23:30:00.000Z';
    await action('/alerts/rules?/save',{connectionId:china.id,target:JSON.stringify(['account',balanceMetric,'CNY']),
      revision:'',threshold:'20',notify:'on'});
    const noticesBeforeSwitch = (await deliveries()).length;
    await collect(openedAt,china.id,true);
    const balanceEpisodes = () => rows(`SELECT a.id,a.created_at,a.resolved_at,d.amount,d.currency,d.threshold
      FROM alerts a JOIN balance_alert_details d ON d.alert_id=a.id
      WHERE a.connection_id=? AND a.kind='low_balance' ORDER BY a.created_at`,china.id);
    const balanceOutbox = id => rows('SELECT state FROM notification_outbox WHERE alert_id=? ORDER BY channel',id);
    const [previous] = await balanceEpisodes();
    assert.ok(previous);
    assert.deepEqual([previous.created_at,previous.resolved_at,previous.amount,previous.currency,previous.threshold],
      [openedAt,null,'10.00125','CNY','20']);
    assert.deepEqual(await balanceOutbox(previous.id),[{state:'pending'}]);
    const previousAttention = 'data-attention-id="balance:'+previous.id+'"';
    assert.ok((await browser('/')).includes(previousAttention));
    const currentWallet = {value:'10.00125',currency:'CNY',observedAt:openedAt};
    const historicalWallet = {...currentWallet,observedAt:productDates.at(-1)+'T23:00:00.000Z'};
    const readsBeforeWalletViews = await readCount();
    assert.deepEqual(await balances(),[currentWallet]);
    assert.deepEqual(await mcpBalances(),[currentWallet]);
    assert.match(await browser(connectionPage),organizationHeadline);
    assert.match(overviewWallet(await browser('/')), /10\.00125/);
    assert.match((await browser(providerPage)).match(providerWallet)?.[0] ?? '', /10\.00125/);
    assert.equal(await readCount(),readsBeforeWalletViews,'wallet views use stored evidence');

    const changeWallet = DB.prepare(`INSERT INTO fixture_wallets VALUES (?,?,?) ON CONFLICT(connection_id)
      DO UPDATE SET organization_id=excluded.organization_id,balance=excluded.balance`);
    await changeWallet.bind(china.id,'fixture-org',null).run();
    await collect('2026-04-22T00:15:00.000Z',china.id,true,'upstream_error');
    assert.deepEqual(await balanceEpisodes(),[previous],'same payer keeps the active episode through a partial refresh');
    assert.deepEqual(await balanceOutbox(previous.id),[{state:'pending'}]);

    const changedAt = '2026-04-22T00:45:00.000Z';
    await changeWallet.bind(china.id,'replacement-fixture-org',null).run();
    await collect(changedAt,china.id,true,'upstream_error');
    const readsAfterSwitch = await readCount();
    assert.deepEqual(await balanceEpisodes(),[{...previous,resolved_at:changedAt}],'confirmed change retires the old episode');
    assert.deepEqual(await balanceOutbox(previous.id),[],'retiring the episode cancels its pending delivery');

    // The unchanged balance refresh advances the current reading while history keeps its first sample of the day.
    const oldWindow = {from:historicalWallet.observedAt,to:'2026-04-22T00:00:00.000Z'};
    assert.deepEqual(await balances(oldWindow),[historicalWallet]);
    assert.deepEqual(await mcpBalances(oldWindow),[historicalWallet]);
    assert.deepEqual(await balances(),[],'the previous payer wallet is not a current balance');
    assert.deepEqual(await mcpBalances(),[]);
    assert.doesNotMatch(await browser(connectionPage),organizationHeadline);
    const switchedOverview = await browser('/');
    assert.ok(!switchedOverview.includes(previousAttention));
    assert.doesNotMatch(overviewWallet(switchedOverview),/10\.00125/);
    assert.doesNotMatch(switchedOverview,new RegExp(`data-overview-balance-connection="${china.id}"`));
    assert.doesNotMatch(await browser(providerPage),providerWallet);
    const oldDate = currentWallet.observedAt.slice(0,10);
    const historicalProvider = await browser(providerPage+'&from='+oldDate+'&to='+oldDate);
    assert.match(historicalProvider.match(providerWallet)?.[0] ?? '',/10\.00125/);
    assert.equal(await readCount(),readsAfterSwitch,'wallet views use stored evidence');

    await changeWallet.bind(china.id,'replacement-fixture-org',125001).run();
    const recoveredAt = '2026-04-22T01:15:00.000Z';
    await collect(recoveredAt,china.id,true);
    const [past,replacement] = await balanceEpisodes();
    assert.deepEqual(past,{...previous,resolved_at:changedAt},'the original alert stays in history');
    assert.ok(replacement && replacement.id !== previous.id);
    assert.deepEqual([replacement.created_at,replacement.resolved_at,replacement.amount,replacement.currency,replacement.threshold],
      [recoveredAt,null,'1.25001','CNY','20']);
    assert.ok((await browser('/')).includes('data-attention-id="balance:'+replacement.id+'"'));
    await runCron('2026-04-22T01:25:00.000Z');
    assert.deepEqual(await balanceOutbox(replacement.id),[{state:'sent'}]);
    const newMessages=(await deliveries()).slice(noticesBeforeSwitch);
    assert.equal(newMessages.filter(message=>message.includes('1.25001')).length,1);
    assert.ok(newMessages.every(message=>!message.includes('10.00125')),'former balance is absent from delivered notices');

    // Two accepted collection jobs can contend at the same observation timestamp.
    await changeWallet.bind(china.id,'tied-fixture-org',77700000).run();
    await DB.prepare('UPDATE connections SET last_attempt_at=NULL WHERE id=?').bind(china.id).run();
    await collect(recoveredAt,china.id,true);
    const authorizedWallet={value:'1.25001',currency:'CNY',observedAt:recoveredAt};
    assert.deepEqual(await balances(),[authorizedWallet],'a tied response from a different payer cannot replace the verified balance');
    assert.deepEqual(await balances({from:recoveredAt,to:'2026-04-22T02:00:00.000Z'}),[authorizedWallet]);
    const selectedWallet=await browser('/?connection='+china.id+'&section=balance&currency=CNY');
    assert.match(overviewWallet(selectedWallet),/1\.25001/);
    assert.doesNotMatch(overviewWallet(selectedWallet),/777/);
    assert.deepEqual(await balanceEpisodes(),[past,replacement],'a tied response leaves the active alert in its existing payer scope');
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
