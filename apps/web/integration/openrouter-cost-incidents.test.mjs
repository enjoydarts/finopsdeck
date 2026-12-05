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

const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
const built = new URL('../.svelte-kit/cloudflare/worker/wrangler.json',import.meta.url);
const token = () => randomBytes(32).toString('base64url');
const metric = 'openrouter.daily_inference_cost';
const setupAt = '2026-03-02T12:00:00.000Z';
const future = Date.parse('2026-05-01T00:00:00Z');
const selected = {id:'0a000000-0000-4000-8000-000000000001',label:'Synthetic OpenRouter account',apiKey:'fixture-openrouter-primary'};
const other = {id:'0a000000-0000-4000-8000-000000000002',label:'Secondary OpenRouter account',apiKey:'fixture-openrouter-secondary'};
const slack = 'https://hooks.slack.com/services/TFIXTURE/BFIXTURE/openrouter-test-endpoint';
const anomalyDay = '2026-03-02';
// At collection it is already March 4 in the admin's time zone.
const activityAt = '2026-03-03T15:00:00.000Z';
const assessAt = '2026-03-03T15:05:00.000Z';
const revisedDay = '2026-03-08';
const revisedAt = '2026-03-09T12:02:00.000Z';
const spike = '24.125000000000000001';
const baselineDays = ['2026-02-23','2026-02-24','2026-02-25','2026-02-26','2026-02-27','2026-02-28','2026-03-01'];
const groupBaselineDays = ['2026-04-10','2026-04-11','2026-04-12','2026-04-13','2026-04-14','2026-04-15','2026-04-16'];
const groupDay = '2026-04-17';
const groupSpike = '25.125000000000000001';
const groupEvidence = {
  ...Object.fromEntries(groupBaselineDays.map(date=>[date,['1','39']])),
  [groupDay]:[groupSpike,'14.874999999999999999'],
  '2026-04-18':['0','40'],
  '2026-04-19':['0','40'],
  '2026-04-20':[groupSpike,'39']
};
const usage = {
  ...Object.fromEntries(baselineDays.map(date=>[date,'1'])),
  [anomalyDay]:spike,
  '2026-03-03':'0',
  '2026-03-04':null,
  '2026-03-05':'-0.5',
  '2026-03-06':'0',
  '2026-03-07':'1',
  [revisedDay]:spike,
  '2026-03-09':spike,
  '2026-03-10':spike,
  ...groupEvidence
};

function workerFixture(entrypoint) {
  return `
    import worker from ${JSON.stringify('./'+basename(entrypoint))};
    import {AsyncLocalStorage} from 'node:async_hooks';
    const bindings = new AsyncLocalStorage();
    const RealDate = Date;
    let now = RealDate.parse(${JSON.stringify(setupAt)});
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    };
    const databasesWithClock = new WeakSet();
    function useFixtureClock(db) {
      if (databasesWithClock.has(db)) return;
      const prepare = db.prepare.bind(db);
      db.prepare = sql => prepare(sql.includes('INSERT INTO issued_forecast_samples') ? sql.replaceAll(
        "strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        "(SELECT strftime('%Y-%m-%dT%H:%M:%fZ',at_ms/1000.0,'unixepoch') FROM fixture_clock)"
      ) : sql);
      databasesWithClock.add(db);
    }
    const clocked = handler => async (event,env,ctx) => {
      useFixtureClock(env.DB);
      now = await env.DB.prepare('SELECT at_ms FROM fixture_clock').first('at_ms');
      const result = await bindings.run(env.DB,()=>worker[handler](event,env,ctx));
      if (handler === 'queue') {
        for (const {body} of event.messages) {
          await env.DB.prepare('INSERT INTO fixture_jobs VALUES (?,?,?)')
            .bind(body.connectionId,body.observedAt,body.historyDate ?? null).run();
        }
      }
      return result;
    };
    export default {...worker,fetch:clocked('fetch'),queue:clocked('queue'),scheduled:clocked('scheduled')};

    const accounts = new Map(${JSON.stringify([selected,other].map(({apiKey,id})=>['Bearer '+apiKey,id]))});
    const dailyUsage = ${JSON.stringify(usage)};
    globalThis.fetch = async (input,init) => {
      const request = new Request(input,init);
      const url = new URL(request.url);
      const db = bindings.getStore();
      if (request.method === 'POST' && url.href === ${JSON.stringify(slack)}) {
        const {text} = await request.json();
        await db.prepare('INSERT INTO fixture_deliveries VALUES (?)').bind(text).run();
        return new Response('ok');
      }
      const id = accounts.get(request.headers.get('authorization'));
      if (request.method !== 'GET' || url.origin !== 'https://openrouter.ai' || !id) {
        throw new Error('Unexpected upstream request in OpenRouter fixture');
      }
      await db.prepare('INSERT INTO fixture_requests VALUES (?,?)').bind(id,url.pathname+url.search).run();
      if (url.pathname === '/api/v1/credits' && !url.search) {
        return Response.json({data:{total_credits:100,total_usage:40}});
      }
      const date = url.searchParams.get('date');
      if (url.pathname !== '/api/v1/activity' || url.search !== '?date='+date || !Object.hasOwn(dailyUsage,date)) {
        throw new Error('Unexpected OpenRouter Activity date');
      }
      const amount = date === ${JSON.stringify(revisedDay)} && now >= RealDate.parse(${JSON.stringify(revisedAt)})
        ? '25' : dailyUsage[date];
      if (amount === null) return Response.json({data:[]});
      const row = {date:date+' 00:00:00',model:'synthetic/chat',model_permaslug:'synthetic/chat-202602',
        endpoint_id:'synthetic-endpoint',provider_name:'Synthetic inference',byok_usage_inference:123,
        requests:1,prompt_tokens:2,completion_tokens:3,reasoning_tokens:4,cached_tokens:5};
      // Emit the exact amount as a JSON number, without converting it to a JS number.
      const entries = Array.isArray(amount)
        ? [[{...row,provider_name:'Synthetic <inference>'},amount[0]],
          [{...row,model:'synthetic/other',model_permaslug:'synthetic/other-202604',
            endpoint_id:'synthetic-other-endpoint',provider_name:'Other inference'},amount[1]]]
        : [[row,amount]];
      const records = entries.map(([detail,value])=>JSON.stringify(detail).slice(0,-1)+',"usage":'+value+'}');
      return new Response('{"data":['+records.join(',')+']}',
        {headers:{'content-type':'application/json'}});
    };
  `;
}

test('OpenRouter routine Activity opens a dated cost incident for the selected connection', {timeout:60_000}, async () => {
  const config = JSON.parse(await readFile(built,'utf8'));
  const root = await mkdtemp(join(tmpdir(),'finopsdeck-openrouter-incidents-'));
  const bundle = join(root,'worker');
  const configPath = join(root,'wrangler.json');
  const fixture = join(bundle,'upstream-fixture.mjs');
  const builtDir = dirname(fileURLToPath(built));
  await cp(builtDir,bundle,{recursive:true,filter:path=>!basename(path).startsWith('.dev.vars')});
  await writeFile(fixture,workerFixture(config.main));
  config.main = fixture;
  config.assets.directory = resolve(builtDir,config.assets.directory);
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
      DB.prepare('CREATE TABLE fixture_requests (connection_id TEXT NOT NULL,path TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_jobs (connection_id TEXT NOT NULL,observed_at TEXT NOT NULL,history_date TEXT)'),
      DB.prepare('CREATE TABLE fixture_deliveries (message TEXT NOT NULL)')
    ]);
    const setClock = at => DB.prepare('UPDATE fixture_clock SET at_ms=?').bind(Date.parse(at)).run();
    await DB.prepare('INSERT INTO fixture_clock VALUES (?)').bind(Date.parse(setupAt)).run();
    const request = (path,options) => server.fetch(new URL(path,base).href,{redirect:'manual',...options});
    const setup = await request('/setup',{method:'POST',headers:{origin:base,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'ja',timeZone:'Asia/Tokyo',displayCurrency:'USD'})});
    assert.equal(setup.status,303);
    const cookie = setup.headers.getSetCookie().map(line=>line.split(';',1)[0]).join('; ');
    assert.match(cookie,/finopsdeck_session=/);
    await DB.prepare('UPDATE sessions SET expires_at=?').bind(future).run();
    const action = async (path,fields,status = 200) => {
      const response = await request(path,{method:'POST',
        headers:{origin:base,cookie,accept:'application/json','x-sveltekit-action':'true'},body:new URLSearchParams(fields)});
      const result = await response.json();
      assert.equal(response.status,status,JSON.stringify(result));
      assert.equal(result.type,status === 200 ? 'success' : 'failure',JSON.stringify(result));
    };
    const browser = async path => {
      const response = await request(path,{headers:{cookie,accept:'text/html'}});
      assert.equal(response.status,200,path);
      return (await response.text()).replaceAll(/<!--[\s\S]*?-->/g,'');
    };
    for (const {id,label,apiKey} of [selected,other]) {
      await DB.batch([
        DB.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
          VALUES (?,'openrouter',?,'connected',?,?)`).bind(id,label,setupAt,future),
        DB.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES (?,?)')
          .bind(id,await encryptCredentials(encryptionKey,id,{apiKey}))
      ]);
    }

    const runCron = async at => {
      await setClock(at);
      const result = await worker.scheduled({cron:'*/5 * * * *',scheduledTime:new Date(at)});
      assert.equal(result.outcome,'ok');
    };
    const finished = async (id,at,historyDate) => {
      const job = DB.prepare(`SELECT 1 FROM fixture_jobs
        WHERE connection_id=? AND observed_at=? AND history_date IS ?`).bind(id,at,historyDate);
      for (let attempt=0;attempt<80;attempt++) {
        if (await job.first()) return;
        await delay(100);
      }
      assert.fail('Collection did not finish for '+id+' at '+at+' ('+historyDate+')');
    };
    const routine = async (at,ids = [selected.id]) => {
      const due = DB.prepare('UPDATE connections SET due_at=? WHERE id=?');
      await DB.batch(ids.map(id=>due.bind(Date.parse(at),id)));
      await runCron(at);
      for (const id of ids) {
        await finished(id,at,null);
        const {status,last_error,last_collected_at} = await DB.prepare(`SELECT status,last_error,last_collected_at
          FROM connections WHERE id=?`).bind(id).first();
        assert.deepEqual([status,last_error,last_collected_at],['connected',null,at]);
      }
      // Prevent unrelated automatic jobs while advancing the fixture clock.
      await DB.batch(ids.map(id=>due.bind(future,id)));
    };
    const importDay = async (date,at,connectionId = selected.id) => {
      await setClock(at);
      await action('/connections/'+connectionId+'?/history',{from:date,to:date});
      await finished(connectionId,at,date);
      const progress = await DB.prepare('SELECT status,last_error FROM connection_backfills WHERE connection_id=?')
        .bind(connectionId).first();
      assert.deepEqual(progress,{status:'completed',last_error:null});
    };
    const progress = () => DB.prepare(`SELECT connection_id,pending_day,last_assessed_day FROM cost_anomaly_progress
      WHERE metric_id=? AND currency='USD' ORDER BY connection_id`).bind(metric).all().then(result=>result.results);
    const incidents = () => DB.prepare(`SELECT id,connection_id,metric_id,currency,opening_assessment,recovery_threshold,
      opened_day,acknowledged_at,healthy_days,resolved_day FROM cost_anomaly_incidents
      WHERE metric_id=? ORDER BY opened_day`).bind(metric).all().then(result=>result.results);
    const notices = () => DB.prepare('SELECT anomaly_incident_id AS incident,state FROM notification_outbox ORDER BY id')
      .all().then(result=>result.results);
    const deliveries = () => DB.prepare('SELECT message FROM fixture_deliveries ORDER BY rowid')
      .all().then(result=>result.results.map(({message})=>message));
    const upstreamCount = () => DB.prepare('SELECT count(*) AS count FROM fixture_requests').first('count');
    const receipt = (id,date) => DB.prepare(`SELECT credit_amount AS amount,observed_at AS observedAt
      FROM openrouter_activity_receipts WHERE connection_id=? AND charge_date=?`).bind(id,date).first();
    const selectConnection = id => action('/alerts/rules?/saveOpenRouterAnomaly',{openrouterConnection:id});

    await routine(setupAt);
    assert.deepEqual(await receipt(selected.id,'2026-03-01'),{amount:'1',observedAt:setupAt});
    assert.deepEqual(await progress(),[],'tracking starts disabled');
    await selectConnection(selected.id);
    assert.match(await browser('/alerts/rules'),/name="openrouterConnection"/);
    await action('/alerts/rules?/saveOpenRouterAnomaly',[
      ['openrouterConnection',other.id],['openrouterConnection',selected.id]
    ],400);
    for (const date of baselineDays.slice(0,-1)) await importDay(date,setupAt);
    await importDay(anomalyDay,'2026-03-03T11:45:00.000Z');
    await runCron('2026-03-03T11:50:00.000Z');
    assert.deepEqual(await progress(),[],'historical import did not schedule assessment');
    assert.deepEqual(await incidents(),[]);

    await action('/alerts/channels?/save',{kind:'slack',revision:'',endpoint:slack,enabled:'on'});
    await action('/alerts/rules?/saveAnomaly',{notify:'on'});
    const beforeRoutine = await upstreamCount();
    await routine(activityAt,[selected.id,other.id]);
    assert.equal(await upstreamCount(),beforeRoutine+4,'each connection collects only Credits and Activity');
    assert.deepEqual(await receipt(selected.id,anomalyDay),{amount:spike,observedAt:activityAt});
    assert.deepEqual(await receipt(other.id,anomalyDay),{amount:spike,observedAt:activityAt});
    assert.deepEqual(await progress(),[{connection_id:selected.id,pending_day:anomalyDay,last_assessed_day:null}]);
    await runCron(assessAt);
    const [incident,...extra] = await incidents();
    assert.ok(incident);
    assert.deepEqual(extra,[]);
    assert.deepEqual([incident.connection_id,incident.metric_id,incident.currency,incident.opened_day,incident.recovery_threshold],
      [selected.id,metric,'USD',anomalyDay,'1']);
    const assessment = JSON.parse(incident.opening_assessment);
    assert.deepEqual([assessment.kind,assessment.observed,assessment.expected,assessment.delta,assessment.baseline.usableDays],
      ['spike',spike,'1','23.125000000000000001',7]);
    assert.deepEqual(await notices(),[{incident:incident.id,state:'pending'}]);

    const incidentHref = '/costs?incident='+incident.id+'#cost-anomaly-'+incident.id;
    const evidenceHref = '/costs?openrouterAnomaly=1&openrouterConnection='+selected.id+
      '&openrouterDate='+anomalyDay+'#openrouter-cost-anomaly-title';
    const escapedEvidence = evidenceHref.replaceAll('&','&amp;');
    const rowPattern = new RegExp('<tr\\b[^>]*id="cost-anomaly-'+incident.id+'"[^>]*>[\\s\\S]*?</tr>');
    const incidentRow = async () => {
      const row = (await browser(incidentHref)).match(rowPattern)?.[0];
      assert.ok(row,'Costs shows the incident');
      return row;
    };
    assert.ok((await incidentRow()).includes(escapedEvidence),'Costs links to the dated OpenRouter evidence');
    const evidence = await browser(evidenceHref);
    assert.match(evidence,/data-openrouter-cost-anomaly="assessed"/);
    assert.ok(evidence.includes(spike));
    const attentionId = 'data-attention-id="anomaly:'+incident.id+'"';
    const overview = await browser('/');
    const attention = overview.split(attentionId)[1]?.split('</li>')[0] ?? '';
    assert.ok(attention.includes(escapedEvidence),'Overview links to the same dated evidence');
    assert.match(attention,/日次 OpenRouter クレジット消費額/);
    assert.ok(attention.includes(spike));

    await runCron('2026-03-03T15:10:00.000Z');
    const acknowledgedAt = '2026-03-03T15:15:00.000Z';
    await runCron(acknowledgedAt);
    assert.equal(await upstreamCount(),beforeRoutine+4,'assessment and delivery make no additional provider reads');
    assert.deepEqual(await notices(),[{incident:incident.id,state:'sent'}]);
    const [message,...duplicate] = await deliveries();
    assert.deepEqual(duplicate,[]);
    assert.match(message,/日次費用の異常検知/);
    assert.match(message,/日次 OpenRouter クレジット消費額/);
    assert.match(message,/基準額 · .*1\.00/);
    assert.match(message,/観測額 · .*24\.125000000000000001/);
    assert.ok(message.includes(base+incidentHref));

    await action('/costs?/acknowledgeAnomaly&incident='+incident.id,{id:incident.id});
    assert.equal((await incidents())[0].acknowledged_at,acknowledgedAt);
    assert.match(await incidentRow(),/>確認済み<\/span>/);
    assert.ok(!(await browser('/')).includes(attentionId));

    const collectAndAssess = async clockDate => {
      await routine(clockDate+'T12:00:00.000Z');
      await runCron(clockDate+'T12:05:00.000Z');
      return (await incidents())[0];
    };
    const firstHealthy = await collectAndAssess('2026-03-04');
    assert.deepEqual([firstHealthy.healthy_days,firstHealthy.resolved_day],[1,null]);
    const openRouterSample = () => DB.prepare(`SELECT forecast_date AS date,source,currency,captured_at AS issuedAt,
      observed_days AS days,daily_amount AS daily,month_end_amount AS forecast
      FROM issued_forecast_samples WHERE connection_id=?`).bind(selected.id).first();
    const issued = await openRouterSample();
    assert.deepEqual(issued,{date:'2026-03-04',source:'openrouter',currency:'USD',issuedAt:'2026-03-04T12:00:00.000Z',
      days:3,daily:'8.375',forecast:'259.62500000000000001'});

    await routine('2026-03-04T12:10:00.000Z');
    assert.deepEqual(await openRouterSample(),issued,'a fresh normal receipt preserves the first issued amount');
    assert.deepEqual(await progress(),[{connection_id:selected.id,pending_day:null,last_assessed_day:'2026-03-03'}]);
    await runCron('2026-03-04T12:15:00.000Z');
    assert.equal((await incidents())[0].healthy_days,1,'another snapshot cannot count the same UTC day twice');
    for (const clockDate of ['2026-03-05','2026-03-06']) {
      const current = await collectAndAssess(clockDate);
      assert.ok(current.healthy_days <= 1,'empty and negative Activity cannot count as healthy');
      assert.equal(current.resolved_day,null);
    }
    const afterGap = await collectAndAssess('2026-03-07');
    assert.deepEqual([afterGap.healthy_days,afterGap.resolved_day],[1,null],'a data gap breaks consecutive recovery');
    const recovered = await collectAndAssess('2026-03-08');
    assert.deepEqual([recovered.healthy_days,recovered.resolved_day],[2,'2026-03-07']);
    assert.equal((await deliveries()).length,1);

    await routine('2026-03-09T12:00:00.000Z');
    assert.equal((await progress())[0].pending_day,revisedDay);
    await importDay(revisedDay,revisedAt);
    assert.deepEqual(await receipt(selected.id,revisedDay),{amount:'25',observedAt:revisedAt});
    assert.equal((await progress())[0].pending_day,null,'replacing the routine receipt invalidates its pending assessment');
    await runCron('2026-03-09T12:05:00.000Z');
    assert.equal((await progress())[0].last_assessed_day,'2026-03-07');
    assert.deepEqual((await incidents()).map(row=>row.id),[incident.id],'a competing history revision invalidates the routine receipt');

    await routine('2026-03-10T12:00:00.000Z');
    await runCron('2026-03-10T12:05:00.000Z');
    const [,next] = await incidents();
    assert.equal(next?.opened_day,'2026-03-09');
    assert.deepEqual(await notices(),[{incident:incident.id,state:'sent'},{incident:next.id,state:'pending'}]);
    const refreshAt = '2026-03-11T12:00:00.000Z';
    await setClock(refreshAt);
    await action('/connections?/collect',{connectionId:selected.id});
    await finished(selected.id,refreshAt,null);
    assert.equal((await progress())[0].pending_day,'2026-03-10');
    await selectConnection('');
    await runCron('2026-03-11T12:05:00.000Z');
    assert.equal((await progress())[0].pending_day,null);
    assert.deepEqual(await notices(),[{incident:incident.id,state:'sent'}]);
    assert.equal((await deliveries()).length,1,'clearing selection cancels the queued notification');
    assert.equal((await incidents()).length,2);

    await setClock('2026-04-17T12:00:00.000Z');
    await DB.prepare('UPDATE connections SET due_at=? WHERE id=?').bind(future,selected.id).run();
    await action('/alerts/rules?/saveOpenRouterAnomaly',{
      openrouterConnection:other.id,openrouterGroupField:'1',openrouterGroupEnabled:'1'
    });
    assert.match(await browser('/alerts/rules'),/name="openrouterGroupEnabled"[^>]*checked/);
    for (const date of groupBaselineDays) await importDay(date,'2026-04-17T12:00:00.000Z',other.id);
    const groups = () => DB.prepare(`SELECT id,openrouter_group_kind AS kind,openrouter_group_id AS groupId,
      opening_assessment AS assessment,healthy_days AS healthyDays,resolved_day AS resolvedDay,acknowledged_at AS acknowledgedAt
      FROM cost_anomaly_incidents WHERE connection_id=? AND openrouter_group_kind IS NOT NULL AND opened_day=? ORDER BY openrouter_group_kind`)
      .bind(other.id,groupDay).all().then(({results})=>results);
    assert.deepEqual(await groups(),[],'imports can populate the baseline without scheduling a group review');
    const beforeGroup = await upstreamCount();
    const collectGroups = at => routine(at,[other.id]);
    await collectGroups('2026-04-18T12:00:00.000Z');
    await runCron('2026-04-18T12:05:00.000Z');
    const [model,provider,...unrelated] = await groups();
    assert.deepEqual(unrelated,[]);
    assert.deepEqual([model?.kind,model?.groupId,provider?.kind,provider?.groupId],
      ['model','model/synthetic%2Fchat-202602','provider','provider/Synthetic%20%3Cinference%3E']);
    for (const item of [model,provider]) {
      const {observed,expected,delta,baseline} = JSON.parse(item.assessment);
      assert.deepEqual([observed,expected,delta,baseline.usableDays],[groupSpike,'1','24.125000000000000001',7]);
    }
    assert.equal((await incidents()).length,2,'a composition change can open group incidents without opening an account incident');
    const pending = (await notices()).slice(1);
    assert.equal(pending.length,1,'both group openings share one delivery');
    assert.ok([model.id,provider.id].includes(pending[0].incident));
    const groupEvidenceHref = escapedEvidence.replace(anomalyDay,groupDay).replace(selected.id,other.id);
    const groupPage = await browser('/costs?incident='+model.id);
    const groupRow = id => groupPage.match(new RegExp('<tr\\b[^>]*id="cost-anomaly-'+id+'"[^>]*>[\\s\\S]*?</tr>'))?.[0] ?? '';
    assert.match(groupRow(model.id),/synthetic\/chat-202602/);
    assert.match(groupRow(provider.id),/Synthetic &lt;inference(?:&gt;|>)/);
    assert.ok(groupRow(model.id).includes(groupEvidenceHref));
    assert.ok(groupRow(provider.id).includes(groupEvidenceHref));
    const groupOverview = await browser('/');
    assert.ok([model.id,provider.id].some(id=>groupOverview.includes('data-attention-id="anomaly:'+id+'"')));
    await action('/costs?/acknowledgeAnomaly&incident='+model.id,{id:model.id});
    assert.ok((await groups())[0].acknowledgedAt);
    await runCron('2026-04-18T12:10:00.000Z');
    assert.equal(await upstreamCount(),beforeGroup+2);
    const groupMessage = (await deliveries())[1];
    assert.match(groupMessage,/synthetic\/chat-202602|Synthetic &lt;inference&gt;/);
    assert.ok(groupMessage.includes(groupSpike));
    assert.deepEqual(await notices(),[{incident:pending[0].incident,state:'sent'}]);
    await collectGroups('2026-04-18T12:15:00.000Z');
    await runCron('2026-04-18T12:20:00.000Z');
    assert.equal((await groups()).length,2);
    assert.equal((await notices()).length,1);

    for (const [at,healthyDays,resolvedDay] of [['2026-04-19',1,null],['2026-04-20',2,'2026-04-19']]) {
      await collectGroups(at+'T12:00:00.000Z');
      await runCron(at+'T12:05:00.000Z');
      assert.deepEqual((await groups()).map(item=>[item.healthyDays,item.resolvedDay]),
        [[healthyDays,resolvedDay],[healthyDays,resolvedDay]]);
      await collectGroups(at+'T12:10:00.000Z');
      await runCron(at+'T12:15:00.000Z');
      assert.deepEqual((await groups()).map(item=>[item.healthyDays,item.resolvedDay]),
        [[healthyDays,resolvedDay],[healthyDays,resolvedDay]]);
    }
    await collectGroups('2026-04-21T12:00:00.000Z');
    await runCron('2026-04-21T12:05:00.000Z');
    const lastAccount = (await incidents()).at(-1);
    assert.equal(lastAccount?.opened_day,'2026-04-20');
    const reopenedGroups = await DB.prepare(`SELECT COUNT(*) AS count FROM cost_anomaly_incidents
      WHERE openrouter_group_kind IS NOT NULL AND opened_day='2026-04-20'`).first('count');
    assert.equal(reopenedGroups,2);
    assert.deepEqual(await notices(),[{incident:pending[0].incident,state:'sent'},{incident:lastAccount.id,state:'pending'}]);
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
