import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { decryptCredentials, encryptCredentials } from '../../../packages/core/src/security.ts';
import { githubPersonalSummaryUrl } from '../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';

const workspace = fileURLToPath(new URL('..', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const token = () => randomBytes(32).toString('base64url');
const fixtureNow = '2026-12-03T14:58:00.000Z';
const slack = 'https://hooks.slack.com/services/TFIXTURE/BFIXTURE/github-personal-cost';
const organizationId = 'e1000000-0000-4000-8000-000000000003';

test('GitHub personal wizard and saved cost evidence isolate verified accounts', { timeout: 90_000 }, async t => {
  const built = join(workspace, '.svelte-kit/cloudflare/worker/wrangler.json');
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-github-personal-'));
  const configPath = join(root, 'wrangler.json');
  const bundle = join(root, 'worker');
  await cp(dirname(built), bundle, { recursive: true, filter: path => !basename(path).startsWith('.dev.vars') });
  const fixture = join(bundle, 'upstream-fixture.mjs');
  await writeFile(fixture, `
    import worker from ${JSON.stringify('./' + basename(config.main))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const context = new AsyncLocalStorage();
    const ActualDate = Date;
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return context.getStore()?.now ?? ActualDate.now(); }
    };
    const clocked = name => async (event, env, ctx) => {
      const now = await env.DB.prepare('SELECT at_ms FROM fixture_github_clock').first('at_ms');
      return context.run({db:env.DB,now}, () => worker[name](event, env, ctx));
    };
    export default { ...worker, fetch: clocked('fetch'), queue: clocked('queue'), scheduled: clocked('scheduled') };
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const { db } = context.getStore();
      if (request.method === 'POST' && url.href === ${JSON.stringify(slack)}) {
        const { text } = await request.json();
        await db.prepare('INSERT INTO fixture_github_deliveries (message) VALUES (?)').bind(text).run();
        return new Response('ok');
      }
      await db.prepare('INSERT INTO fixture_github_requests (path) VALUES (?)').bind(url.pathname + url.search).run();
      const apiKey = request.headers.get('authorization')?.replace(/^Bearer /, '');
      const profiles = {
        'fixture-plan-denied': {login:'fixture-user', id:123},
        'fixture-initial-token': {login:'fixture-user', id:123},
        'fixture-other-account': {login:'fixture-user', id:345},
        'fixture-replacement-token': {login:'fixture-renamed', id:123},
        'fixture-comparison-token': {login:'fixture-comparison', id:678},
        'fixture-tracked-token': {login:'fixture-tracked', id:789},
        'fixture-tracked-peer-token': {login:'fixture-tracked-renamed', id:789}
      };
      if (url.origin !== 'https://api.github.com' || request.method !== 'GET' || !Object.hasOwn(profiles, apiKey)) {
        throw new Error('Unexpected upstream fetch in GitHub wizard test');
      }
      const { login, id } = profiles[apiKey];
      if (url.pathname === '/user') return Response.json({login,id,type:'User'});
      const billingPath = '/users/' + login + '/settings/billing';
      if (![billingPath + '/usage/summary', billingPath + '/ai_credit/usage'].includes(url.pathname)) {
        throw new Error('Unexpected GitHub billing scope');
      }
      if (apiKey === 'fixture-plan-denied') return new Response(null, {status:403});
      const timePeriod = {
        year:Number(url.searchParams.get('year')),
        month:Number(url.searchParams.get('month')),
        day:Number(url.searchParams.get('day'))
      };
      let usageItems = [];
      if (id === 789 && url.pathname.endsWith('/usage/summary')) {
        const {year,month,day} = timePeriod;
        const date = [year,String(month).padStart(2,'0'),String(day).padStart(2,'0')].join('-');
        const entry = await db.prepare('SELECT amount,packages FROM fixture_github_daily_costs WHERE date=?').bind(date).first();
        if (entry?.amount != null) usageItems.push({product:'Actions',sku:'actions_linux',unitType:'minutes',netAmount:entry.amount});
        if (entry?.packages != null) usageItems.push({product:'Packages',sku:'packages_storage',unitType:'gb-hours',netAmount:entry.packages});
      } else if (apiKey === 'fixture-comparison-token') {
        if (url.pathname.endsWith('/ai_credit/usage')) {
          usageItems = [{product:'Copilot',sku:'AI Credit',unitType:'ai-credits',netAmount:1000}];
        } else if (timePeriod.month === 11) {
          const actions = netAmount => ({product:'Actions',sku:'actions_linux',unitType:'minutes',netAmount});
          const packages = netAmount => ({product:'Packages',sku:'packages_storage',unitType:'gb-hours',netAmount});
          if (timePeriod.day === 19) usageItems = [actions('0'),packages('0')];
          else if (timePeriod.day <= 26) usageItems = [actions('1.500000000000000001'),packages('0.5')];
          else if (timePeriod.day === 27) usageItems = [actions('500'),{...packages(undefined),grossAmount:'600'}];
          else if (timePeriod.day === 29) usageItems = [actions('11.500000000000000003'),packages('0.5'),
            {product:'Codespaces',sku:'codespaces_storage',unitType:'gb-hours',netAmount:'0'}];
          else if (timePeriod.day === 30) usageItems = [actions('-0.25'),packages('0')];
        } else {
          usageItems = [
            {product:'Actions',sku:'actions_linux',unitType:'minutes',
              ...(timePeriod.day === 1
                ? {netAmount:0,grossQuantity:10,pricePerUnit:0.1,grossAmount:1,discountAmount:1}
                : {netAmount:4,grossQuantity:30,pricePerUnit:0.2,grossAmount:6,discountAmount:2})},
            {product:'Packages',sku:'packages_storage',unitType:'gb-hours',netAmount:timePeriod.day === 1 ? 1.25 : -0.5}
          ];
        }
      }
      // Emit the exact JSON numeric tokens GitHub reports before the adapter parses them.
      const body = JSON.stringify({user:login,timePeriod,usageItems})
        .replace(/"(netAmount|grossAmount)":"(-?\\d+(?:\\.\\d+)?)"/g, '"$1":$2');
      return new Response(body, { headers: { 'content-type':'application/json' } });
    };
  `);
  config.main = fixture;
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  const setupToken = token();
  const encryptionKey = token();
  await writeFile(configPath, JSON.stringify(config));
  const server = createTestHarness({
    root,
    workers: [{ configPath, secrets: { SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: encryptionKey } }]
  });

  try {
    const base = (await server.listen()).url.origin;
    const worker = server.getWorker();
    const { DB } = await worker.getEnv();
    const files = (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_github_requests (path TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_github_deliveries (message TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_github_daily_costs (date TEXT PRIMARY KEY, amount TEXT, packages TEXT)'),
      DB.prepare('CREATE TABLE fixture_github_clock (at_ms INTEGER NOT NULL)'),
      DB.prepare('INSERT INTO fixture_github_clock VALUES (?)').bind(Date.parse(fixtureNow))
    ]);
    const request = (path, init) => server.fetch(new URL(path, base).href, { redirect: 'manual', ...init });
    const setup = await request('/setup', {
      method: 'POST', headers: { origin: base, accept: 'text/html' },
      body: new URLSearchParams({ setupToken, password: token(), locale: 'en', timeZone: 'UTC', displayCurrency: 'USD' })
    });
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    assert.match(cookie, /finopsdeck_session=/);
    const headers = { cookie, accept: 'text/html' };
    const wizard = '/connections/new/github';

    const org = await request(wizard, { headers });
    assert.equal(org.status, 200);
    const orgHtml = await org.text();
    assert.match(orgHtml, /action="\/oauth\/connect\/github"/);
    assert.match(orgHtml, /name="organization"[^>]+required/);
    assert.doesNotMatch(orgHtml, /name="username"/);
    const personalLink = orgHtml.match(/href="(\?scope=personal)"/)?.[1];
    assert.ok(personalLink, 'the organization wizard links to the personal scope');

    const personal = await request(wizard + personalLink, { headers });
    assert.equal(personal.status, 200);
    const personalHtml = await personal.text();
    assert.match(personalHtml, /name="username"[^>]+required/);
    assert.match(personalHtml, /name="apiKey"[^>]+required/);
    assert.match(personalHtml, /name="githubScope" value="personal"/);
    assert.doesNotMatch(personalHtml, /name="organization"|action="\/oauth\/connect\/github"/);
    const action = personalHtml.match(/action="(\?\/connect(?:&amp;|&)scope=personal)"/)?.[1];
    assert.ok(action, 'the personal form action carries its scope across the POST');
    const submit = (values, origin = base) => request(wizard + action.replace('&amp;', '&'), {
      method: 'POST', headers: { ...headers, origin }, body: new URLSearchParams(values)
    });
    const values = { label: 'My GitHub', githubScope: 'personal', username: 'fixture-user' };
    assert.equal((await submit(values, 'https://other.example')).status, 403);
    const invalid = await submit(values);
    assert.equal(invalid.status, 400);
    const invalidHtml = await invalid.text();
    assert.match(invalidHtml, /href="\?scope=personal" aria-current="page"/);
    assert.match(invalidHtml, /name="username"/);
    assert.doesNotMatch(invalidHtml, /name="organization"|action="\/oauth\/connect\/github"/);
    const planDenied = await submit({ ...values, apiKey: 'fixture-plan-denied' });
    assert.equal(planDenied.status, 403);
    const planDeniedHtml = await planDenied.text();
    assert.match(planDeniedHtml, /href="\?scope=personal" aria-current="page"/);
    assert.match(planDeniedHtml, /could not verify access to personal billing/);
    assert.doesNotMatch(planDeniedHtml, /fixture-plan-denied/);
    assert.equal(await DB.prepare('SELECT COUNT(*) AS count FROM connections').first('count'), 0);

    const saved = await submit({ ...values, apiKey: 'fixture-initial-token' });
    assert.equal(saved.status, 200);
    assert.doesNotMatch(await saved.text(), /fixture-initial-token/);
    const connectionId = await DB.prepare("SELECT id FROM connections WHERE provider_id='github'").first('id');
    assert.ok(connectionId);
    const readCredentials = async () => {
      const encrypted = await DB.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').bind(connectionId).first('encrypted');
      return decryptCredentials(encryptionKey, connectionId, encrypted);
    };
    assert.deepEqual(await readCredentials(), { apiKey: 'fixture-initial-token', username: 'fixture-user', githubUserId: '123' });
    assert.equal(await DB.prepare('SELECT 1 FROM outbound_oauth_grants WHERE connection_id=?').bind(connectionId).first(), null);

    const detail = '/connections/' + encodeURIComponent(connectionId);
    const detailResponse = await request(detail, { headers });
    assert.equal(detailResponse.status, 200);
    const detailHtml = await detailResponse.text();
    assert.match(detailHtml, /Personal billing/);
    assert.match(detailHtml, /action="\?\/replaceGitHubPersonal"/);
    const replace = apiKey => request(detail + '?/replaceGitHubPersonal', {
      method: 'POST', headers: { ...headers, origin: base }, body: new URLSearchParams({ apiKey })
    });
    const other = await replace('fixture-other-account');
    assert.equal(other.status, 403);
    assert.equal((await readCredentials()).apiKey, 'fixture-initial-token');
    const replacement = await replace('fixture-replacement-token');
    assert.equal(replacement.status, 200);
    assert.doesNotMatch(await replacement.text(), /fixture-replacement-token/);
    assert.deepEqual(await readCredentials(), { apiKey: 'fixture-replacement-token', username: 'fixture-renamed', githubUserId: '123' });

    await assertBillingCoverage(DB, request, cookie, connectionId, base);
    const comparable = await submit({label:'Personal product comparison',githubScope:'personal',
      username:'fixture-comparison',apiKey:'fixture-comparison-token'});
    assert.equal(comparable.status,200);
    await assertCostChanges(DB, request, cookie, base);
    await t.test('saved GitHub personal reports support daily anomalies across REST, MCP and Costs',
      () => assertCostAnomalies(DB, request, cookie, base));
    await t.test('selected GitHub personal snapshots open one USD incident per payer day and recover from two verified days',
      () => assertAutomaticCostIncidents(DB, worker, request, submit, cookie, base, encryptionKey));
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

async function assertAutomaticCostIncidents(db, worker, request, submit, cookie, origin, encryptionKey) {
  const metric = 'github.daily_metered_cost';
  const openingDay = '2026-12-03';
  const spike = '12.000000000000000003';
  const baseline = ['2026-11-26','2026-11-27','2026-11-28','2026-11-29','2026-11-30','2026-12-01','2026-12-02'];
  const future = Date.parse('2027-02-01T00:00:00Z');
  const setCost = db.prepare('INSERT OR REPLACE INTO fixture_github_daily_costs (date,amount) VALUES (?,?)');
  await db.batch([
    ...baseline.map(date => setCost.bind(date,'2')),
    setCost.bind(openingDay,spike),
    setCost.bind('2026-12-04','0'),
    setCost.bind('2026-12-05','1.5'),
    setCost.bind('2026-12-06','2'),
    setCost.bind('2026-12-07',spike),
    db.prepare('UPDATE connections SET due_at=?').bind(future),
    db.prepare('INSERT INTO fx_ecb_refresh (id,next_at) VALUES (1,?)').bind(future),
    db.prepare('INSERT INTO credentials (connection_id,encrypted) VALUES (?,?)').bind(organizationId,
      await encryptCredentials(encryptionKey,organizationId,{organization:'fixture-org',apiKey:'fixture-org-token'}))
  ]);

  const action = async (path, fields, status = 200) => {
    const response = await request(path,{method:'POST',
      headers:{cookie,origin,accept:'application/json','x-sveltekit-action':'true'},body:new URLSearchParams(fields)});
    const body = await response.text();
    assert.equal(response.status,status,path+' '+body);
    assert.equal(JSON.parse(body).type,status === 200 ? 'success' : 'failure',path+' '+body);
  };
  const browser = async path => {
    const response = await request(path,{headers:{cookie,accept:'text/html'}});
    assert.equal(response.status,200,path);
    return (await response.text()).replaceAll(/<!--[\s\S]*?-->/g,'');
  };
  const select = (id, status) => action('/alerts/rules?/saveGitHubAnomaly',{githubConnection:id},status);
  const setClock = at => db.prepare('UPDATE fixture_github_clock SET at_ms=?').bind(Date.parse(at)).run();
  const runCron = async at => {
    await setClock(at);
    const result = await worker.scheduled({cron:'*/5 * * * *',scheduledTime:new Date(at)});
    assert.equal(result.outcome,'ok');
  };
  const waitForCollection = async (id, at) => {
    const state = db.prepare('SELECT status,last_error,last_collected_at FROM connections WHERE id=?').bind(id);
    let last;
    for (let attempt=0;attempt<80;attempt++) {
      last = await state.first();
      if (last?.last_collected_at === at && last.status === 'connected') break;
      await delay(100);
    }
    assert.deepEqual(last,{status:'connected',last_error:null,last_collected_at:at},'Routine collection at '+at);
    await db.prepare('UPDATE connections SET due_at=? WHERE id=?').bind(future,id).run();
  };
  const connect = async (label, username, apiKey) => {
    assert.equal((await submit({label,githubScope:'personal',username,apiKey})).status,200);
    const id = await db.prepare('SELECT id FROM connections WHERE label=?').bind(label).first('id');
    assert.ok(id);
    await waitForCollection(id,fixtureNow);
    return id;
  };
  const collect = async (id, at, manual = false) => {
    if (manual) {
      await setClock(at);
      await action('/connections?/collect',{connectionId:id});
    } else {
      await db.prepare('UPDATE connections SET due_at=? WHERE id=?').bind(Date.parse(at),id).run();
      await runCron(at);
    }
    await waitForCollection(id,at);
  };
  const importDay = async (id, at, date) => {
    await setClock(at);
    await action('/connections/'+id+'?/history',{from:date,to:date});
    const progress = db.prepare('SELECT status,last_error FROM connection_backfills WHERE connection_id=?').bind(id);
    let latest;
    for (let attempt=0;attempt<80;attempt++) {
      latest = await progress.first();
      if (latest?.status !== 'pending') break;
      await delay(100);
    }
    assert.deepEqual(latest,{status:'completed',last_error:null},date);
  };
  const rows = async (sql,...args) => (await db.prepare(sql).bind(...args).all()).results;
  const pending = () => rows(`SELECT connection_id,currency,pending_day FROM cost_anomaly_progress
    WHERE metric_id=? AND pending_token IS NOT NULL ORDER BY connection_id`,metric);
  const incidents = () => rows(`SELECT id,connection_id,currency,opening_assessment,recovery_threshold,opened_day,
    acknowledged_at,healthy_days,resolved_day FROM cost_anomaly_incidents WHERE metric_id=? ORDER BY opened_day`,metric);
  const assessed = () => rows('SELECT billing_account_key,last_assessed_day FROM github_personal_cost_anomaly_assessed_days');
  const notices = () => rows('SELECT anomaly_incident_id AS incident,state FROM notification_outbox WHERE anomaly_incident_id IS NOT NULL ORDER BY id');
  const deliveries = () => rows('SELECT message FROM fixture_github_deliveries ORDER BY rowid');
  const charges = (id,date) => db.prepare(`SELECT reported_cost AS amount,billing_currency AS currency,observed_at AS observedAt
    FROM cost_records WHERE connection_id=? AND metric_id=? AND charge_period_start=? ORDER BY observed_at DESC LIMIT 1`)
    .bind(id,metric,date+'T00:00:00.000Z').first();
  const readCount = () => db.prepare('SELECT count(*) AS count FROM fixture_github_requests').first('count');
  const primary = await connect('Synthetic monitored GitHub personal','fixture-tracked','fixture-tracked-token');
  const peer = await connect('Second credential for monitored GitHub personal','fixture-tracked-renamed','fixture-tracked-peer-token');
  const payer = await accountKey('github','user/789');

  assert.deepEqual(await charges(primary,'2026-12-02'),{amount:'2',currency:'USD',observedAt:fixtureNow});
  await runCron('2026-12-03T15:00:00.000Z');
  assert.deepEqual(await pending(),[],'routine collection starts with monitoring disabled');
  assert.deepEqual(await incidents(),[]);
  await select(organizationId,400);
  await action('/connections?/pause',{connectionId:primary});
  await select(primary,400);
  await action('/connections?/resume',{connectionId:primary});
  await waitForCollection(primary,'2026-12-03T15:00:00.000Z');
  await action('/alerts/channels?/save',{kind:'slack',revision:'',endpoint:slack,enabled:'on'});
  await action('/alerts/rules?/saveAnomaly',{notify:'on'});
  for (const day of baseline) await importDay(primary,'2026-12-03T15:10:00.000Z',day);
  await collect(primary,'2026-12-04T00:00:00.000Z');
  assert.equal((await charges(primary,openingDay)).amount,spike);
  assert.deepEqual(await pending(),[],'the global notification switch does not select GitHub monitoring');
  await runCron('2026-12-04T00:01:00.000Z');
  assert.deepEqual(await incidents(),[]);
  assert.deepEqual(await notices(),[]);

  await select(primary);
  await action('/alerts/rules?/saveGitHubAnomaly',[['githubConnection',primary],['githubConnection',peer]],400);
  assert.match(await browser('/alerts/rules'),/name="githubConnection"/);
  const historyAt = '2026-12-04T00:02:00.000Z';
  await importDay(primary,historyAt,openingDay);
  assert.deepEqual(await charges(primary,openingDay),{amount:spike,currency:'USD',observedAt:historyAt});
  await runCron('2026-12-04T00:05:00.000Z');
  assert.deepEqual(await pending(),[],'history import cannot arm evaluation for yesterday');
  assert.deepEqual(await assessed(),[]);
  assert.deepEqual(await incidents(),[]);

  const beforeCollection = await readCount();
  await collect(primary,'2026-12-04T00:10:00.000Z');
  assert.deepEqual(await charges(primary,openingDay),{amount:spike,currency:'USD',observedAt:'2026-12-04T00:10:00.000Z'});
  assert.deepEqual(await pending(),[{connection_id:primary,currency:'USD',pending_day:openingDay}]);
  const afterCollection = await readCount();
  assert.equal(afterCollection-beforeCollection,3,'routine collection still uses the profile and both billing endpoints');
  await runCron('2026-12-04T00:15:00.000Z');
  const [incident,...unexpected] = await incidents();
  assert.ok(incident,'the normal snapshot opened an incident for the previous UTC day');
  assert.deepEqual(unexpected,[]);
  assert.deepEqual([incident.connection_id,incident.currency,incident.opened_day,incident.recovery_threshold],
    [primary,'USD',openingDay,'2']);
  const assessment = JSON.parse(incident.opening_assessment);
  assert.deepEqual([assessment.kind,assessment.observed,assessment.expected,assessment.delta,assessment.baseline.usableDays],
    ['spike',spike,'2','10.000000000000000003',7]);
  assert.deepEqual(await assessed(),[{billing_account_key:payer,last_assessed_day:openingDay}]);
  assert.deepEqual(await notices(),[{incident:incident.id,state:'pending'}]);

  const incidentHref = '/costs?incident='+incident.id+'#cost-anomaly-'+incident.id;
  const attentionId = 'data-attention-id="anomaly:'+incident.id+'"';
  const assertEvidenceLink = section => {
    const anchor = section.match(/<a\b[^>]*href="([^"]*githubAnomaly=1[^"]*)"[^>]*>/);
    assert.ok(anchor,'the incident links to the dated GitHub evidence');
    assert.match(anchor[0],/data-sveltekit-preload-data="false"/);
    const href = new URL(anchor[1].replaceAll('&amp;','&'),origin);
    assert.equal(href.pathname,'/costs');
    assert.equal(href.hash,'#github-cost-anomaly-title');
    assert.equal(href.searchParams.get('githubConnection'),primary);
    assert.equal(href.searchParams.get('githubDate'),openingDay);
    return href;
  };
  const costsHtml = await browser(incidentHref);
  const incidentRow = costsHtml.match(new RegExp('<tr\\b[^>]*id="cost-anomaly-'+incident.id+'"[^>]*>[\\s\\S]*?</tr>'))?.[0] ?? '';
  const evidence = await browser(assertEvidenceLink(incidentRow));
  assert.match(evidence,/data-github-cost-anomaly="assessed"/);
  assert.match(evidence,/data-github-anomaly-receipt="comparable"/);
  assert.ok(evidence.includes(spike),'the dated report preserves the original USD decimal');
  const attention = (await browser('/')).split(attentionId)[1]?.split('</li>')[0] ?? '';
  assertEvidenceLink(attention);

  await runCron('2026-12-04T00:20:00.000Z');
  assert.equal(await readCount(),afterCollection,'evaluation, evidence and notification use the saved ledger');
  assert.deepEqual(await notices(),[{incident:incident.id,state:'sent'}]);
  const [{message},...additional] = await deliveries();
  assert.deepEqual(additional,[]);
  assert.match(message,/GitHub/);
  assert.match(message,/\(UTC\)/);
  assert.ok(message.includes('USD') && message.includes(spike));
  assert.ok(message.includes(origin+incidentHref));

  const acknowledge = () => action('/costs?/acknowledgeAnomaly&incident='+incident.id,{id:incident.id});
  await acknowledge();
  assert.equal((await incidents())[0].acknowledged_at,'2026-12-04T00:20:00.000Z');
  assert.ok(!(await browser('/')).includes(attentionId));

  for (const day of baseline) await importDay(peer,'2026-12-04T00:21:00.000Z',day);
  await select(peer);
  await collect(peer,'2026-12-04T00:26:00.000Z',true);
  assert.equal((await charges(peer,openingDay)).amount,spike);
  assert.deepEqual(await pending(),[],'a second credential for the payer cannot arm an assessed day');
  await runCron('2026-12-04T00:30:00.000Z');
  assert.deepEqual(await assessed(),[{billing_account_key:payer,last_assessed_day:openingDay}]);
  assert.deepEqual((await incidents()).map(row=>[row.id,row.acknowledged_at]),[[incident.id,'2026-12-04T00:20:00.000Z']]);
  assert.equal((await deliveries()).length,1);

  const recovery = async (nextDay, expected) => {
    await collect(peer,nextDay+'T00:05:00.000Z');
    await runCron(nextDay+'T00:10:00.000Z');
    const current = (await incidents())[0];
    assert.deepEqual([current.id,current.healthy_days,current.resolved_day],[incident.id,...expected],nextDay);
  };
  await recovery('2026-12-05',[1,null]);
  assert.equal((await charges(peer,'2026-12-04')).amount,'0');
  await runCron('2026-12-05T00:15:00.000Z');
  assert.equal((await incidents())[0].healthy_days,1,'a retried Cron cannot count the same healthy day again');
  await setCost.bind('2026-12-04',null).run();
  await importDay(peer,'2026-12-05T00:20:00.000Z','2026-12-04');
  assert.equal((await charges(peer,'2026-12-04')).amount,null);
  await recovery('2026-12-06',[1,null]);
  await recovery('2026-12-07',[2,'2026-12-06']);
  assert.equal((await deliveries()).length,1);

  await collect(peer,'2026-12-08T00:05:00.000Z');
  assert.deepEqual(await pending(),[{connection_id:peer,currency:'USD',pending_day:'2026-12-07'}]);
  await setCost.bind('2026-12-07','12.000000000000000004').run();
  await importDay(peer,'2026-12-08T00:07:00.000Z','2026-12-07');
  assert.equal((await charges(peer,'2026-12-07')).amount,'12.000000000000000004');
  await runCron('2026-12-08T00:10:00.000Z');
  assert.deepEqual(await pending(),[]);
  assert.deepEqual(await assessed(),[{billing_account_key:payer,last_assessed_day:'2026-12-06'}]);
  assert.deepEqual((await incidents()).map(row=>row.id),[incident.id],'a history correction invalidates the pending snapshot');
  assert.equal((await deliveries()).length,1);

  const productDay = '2027-01-10';
  const productBaseline = ['2027-01-03','2027-01-04','2027-01-05','2027-01-06','2027-01-07','2027-01-08','2027-01-09'];
  const setProducts = db.prepare('INSERT INTO fixture_github_daily_costs (date,amount,packages) VALUES (?,?,?)');
  await db.batch([
    db.prepare('UPDATE sessions SET expires_at=?').bind(future),
    ...productBaseline.map(date=>setProducts.bind(date,'2','38')),
    setProducts.bind(productDay,spike,'27.999999999999999997'),
    setProducts.bind('2027-01-11','0','40'),
    setProducts.bind('2027-01-12','0','40')
  ]);
  await setClock('2027-01-10T12:00:00.000Z');
  await action('/alerts/rules?/saveGitHubAnomaly',{
    githubConnection:peer,githubProductField:'1',githubProductEnabled:'1'
  });
  assert.match(await browser('/alerts/rules'),/name="githubProductEnabled"[^>]*checked/);
  for (const date of productBaseline) await importDay(peer,'2027-01-10T12:05:00.000Z',date);
  const productIncidents = () => rows(`SELECT id,connection_id AS connection,billing_account_key AS payer,
    github_product_id AS product,opening_assessment AS assessment,healthy_days AS healthyDays,resolved_day AS resolvedDay,
    acknowledged_at AS acknowledgedAt FROM cost_anomaly_incidents WHERE github_product_id IS NOT NULL ORDER BY opened_day,id`);
  assert.deepEqual(await productIncidents(),[]);
  await collect(peer,'2027-01-11T00:05:00.000Z');
  const beforeProductAssessment = await readCount();
  await runCron('2027-01-11T00:10:00.000Z');
  const [product,...extras] = await productIncidents();
  assert.ok(product,'a product spike opens even when the account total remains stable');
  assert.deepEqual(extras,[]);
  assert.equal((await incidents()).length,1,'the stable account total did not open another incident');
  assert.deepEqual([product.connection,product.payer,product.product],[peer,payer,'product/actions']);
  const productAssessment = JSON.parse(product.assessment);
  assert.deepEqual([productAssessment.kind,productAssessment.observed,productAssessment.expected,productAssessment.delta],
    ['spike',spike,'2','10.000000000000000003']);
  const productPath = '/costs?incident='+product.id+'#cost-anomaly-'+product.id;
  const productRow = (await browser(productPath)).match(new RegExp('<tr\\b[^>]*id="cost-anomaly-'+product.id+'"[^>]*>[\\s\\S]*?</tr>'))?.[0] ?? '';
  assert.match(productRow,/Product · Actions/);
  assert.ok(productRow.includes('githubConnection='+peer+'&amp;githubDate='+productDay));
  const productAttention = 'data-attention-id="anomaly:'+product.id+'"';
  assert.ok((await browser('/')).includes(productAttention));
  await runCron('2027-01-11T00:15:00.000Z');
  assert.equal(await readCount(),beforeProductAssessment,'product review and delivery read no upstream evidence');
  assert.deepEqual(await notices(),[{incident:product.id,state:'sent'}]);
  const productDelivery = (await deliveries())[1].message;
  assert.match(productDelivery,/Product · Actions/);
  assert.ok(productDelivery.replaceAll(',','').includes(spike));
  assert.ok(productDelivery.includes(origin+productPath));
  await action('/costs?/acknowledgeAnomaly&incident='+product.id,{id:product.id});
  assert.ok((await productIncidents())[0].acknowledgedAt);
  assert.ok(!(await browser('/')).includes(productAttention));
  for (const [received,healthyDays,expected] of [['2027-01-12',1,null],['2027-01-13',2,'2027-01-12']]) {
    await collect(peer,received+'T00:05:00.000Z');
    await runCron(received+'T00:10:00.000Z');
    const [row] = await productIncidents();
    assert.deepEqual([row.id,row.healthyDays,row.resolvedDay],[product.id,healthyDays,expected]);
    await collect(peer,received+'T05:05:00.000Z');
    await runCron(received+'T05:10:00.000Z');
  }
  await action('/alerts/rules?/saveGitHubAnomaly',{
    githubConnection:primary,githubProductField:'1',githubProductEnabled:'1'
  });
  await collect(primary,'2027-01-13T05:15:00.000Z');
  assert.deepEqual(await pending(),[],'a second credential cannot repeat a product assessment on the same payer-day');
  assert.equal((await productIncidents()).length,1);
  assert.equal((await deliveries()).length,2);
}

async function assertBillingCoverage(db, request, cookie, connectionId, origin) {
  const payer = 'user/123';
  const otherPayer = 'user/345';
  const receiptConnection = 'e1000000-0000-4000-8000-000000000001';
  const otherConnection = 'e1000000-0000-4000-8000-000000000002';
  const metric = 'github.daily_metered_cost';
  const start = '2026-11-29T00:00:00.000Z';
  const end = '2026-11-30T00:00:00.000Z';
  const firstRead = '2026-11-30T01:00:00.000Z';
  const emptyRead = '2026-11-30T02:00:00.000Z';
  const zeroRead = '2026-11-30T03:00:00.000Z';
  const firstAmount = '9.00000000000000001';
  const otherAmount = '7.25';

  const newConnection = db.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES (?,'github',?,'connected',?,?)`);
  await db.batch([
    newConnection.bind(receiptConnection, 'Second connection for the same GitHub payer', start, Date.now() + 3600000),
    newConnection.bind(otherConnection, 'Different GitHub payer', start, Date.now() + 3600000)
  ]);
  const record = db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,reported_cost,
      completeness,observed_at)
    VALUES (?,?,?,'provider_api',?,?,'USD',?,?,?,?,'daily','account',?,?,?)
    ON CONFLICT (connection_id,source_record_key) DO UPDATE
      SET reported_cost=excluded.reported_cost,observed_at=excluded.observed_at`);
  const recordFor = async (id, resource, value, observedAt) => {
    const billingAccountKey = await accountKey('github',resource);
    const version = value === null ? 'github/personal-absence' : 'github/1';
    const sourceKey = JSON.stringify(value === null
      ? [version,billingAccountKey,start] : [metric,resource,'USD',start,end]);
    return record.bind(id, sourceKey, version, githubPersonalSummaryUrl, billingAccountKey,
      start, end, value === null ? resource : null, metric, value, value === null ? 'unknown' : 'complete', observedAt);
  };
  const reading = (table, current = '') => db.prepare(`INSERT INTO ${table} (connection_id,resource_id,metric_id,kind,value,unit,
      currency,source,quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES (?,?,?,'cost',?,'money','USD','api','actual','account','complete',?,?,?) ${current}`);
  const observation = reading('observations');
  const current = reading('metric_current', `ON CONFLICT (connection_id,resource_id,metric_id,currency)
    DO UPDATE SET value=excluded.value,observed_at=excluded.observed_at,period_start=excluded.period_start,period_end=excluded.period_end`);
  const writeTotal = async (id, resource, value, observedAt) => {
    const fields = [id, resource, metric, value, observedAt, start, end];
    await db.batch([observation.bind(...fields), current.bind(...fields), await recordFor(id,resource,value,observedAt)]);
  };
  await writeTotal(connectionId,payer,firstAmount,firstRead);
  await writeTotal(otherConnection,otherPayer,otherAmount,firstRead);

  const from = '2026-11-30';
  const to = '2026-12-01';
  const json = async (path, args) => {
    const response = await request(path + '?' + new URLSearchParams(args), { headers: { cookie, accept: 'application/json' } });
    assert.equal(response.status,200);
    return (await response.json()).data;
  };
  const totals = rows => rows.filter(row => row.metricId === metric).map(row => [row.resourceId,row.value,row.observedAt]);
  const readCurrent = id => json('/api/v1/costs',{ connectionId:id }).then(totals);
  const readHistory = () => json('/api/v1/costs',{ connectionId, from, to }).then(totals);
  const readRaw = () => json('/api/v1/exports',{ connectionId, from, to }).then(totals);
  const readMcpHistory = async () => {
    const response = await request('/mcp', {
      method: 'POST',
      headers: { cookie, origin, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
        params:{name:'get_cost_history',arguments:{connectionId,metricId:metric,from,to}}})
    });
    assert.equal(response.status,200);
    return totals((await response.json()).result.structuredContent.data);
  };

  const original = [payer,firstAmount,firstRead];
  assert.deepEqual(await readCurrent(connectionId),[original]);
  assert.deepEqual(await readHistory(),[original]);

  // A receipt from another connection for the same payer leaves only the raw evidence.
  await (await recordFor(receiptConnection,payer,null,emptyRead)).run();
  assert.deepEqual(await readCurrent(connectionId),[]);
  assert.deepEqual(await readHistory(),[]);
  assert.deepEqual(await readMcpHistory(),[]);
  assert.deepEqual(await readRaw(),[original]);
  assert.deepEqual(await readCurrent(otherConnection),[[otherPayer,otherAmount,firstRead]]);

  await writeTotal(connectionId,payer,'0',zeroRead);
  const zero = [payer,'0',zeroRead];
  assert.deepEqual(await readCurrent(connectionId),[zero]);
  assert.deepEqual(await readHistory(),[zero]);
  assert.deepEqual(await readMcpHistory(),[zero]);
  assert.deepEqual(await readRaw(),[zero,original]);
}

async function assertCostAnomalies(db, request, cookie, origin) {
  const label = 'Personal product comparison';
  const connectionId = await db.prepare('SELECT id FROM connections WHERE label=?').bind(label).first('id');
  const candidate = '2026-11-29';
  const zero = '2026-11-19';
  const partial = '2026-11-27';
  const empty = '2026-11-28';
  const missing = '2026-11-18';
  const adjustment = '2026-11-30';

  const progress = db.prepare('SELECT status,last_error FROM connection_backfills WHERE connection_id=?').bind(connectionId);
  for (let day=19;day<=30;day++) {
    const date = '2026-11-' + day;
    const history = await request('/connections/'+connectionId+'?/history', {
      method:'POST', headers:{cookie,origin,accept:'application/json','x-sveltekit-action':'true'},
      body:new URLSearchParams({from:date,to:date})
    });
    assert.equal(history.status,200,date);
    assert.equal((await history.json()).type,'success',date);
    let latest;
    for (let attempt=0;attempt<60;attempt++) {
      latest = await progress.first();
      if (latest?.status !== 'pending') break;
      await delay(100);
    }
    assert.deepEqual(latest,{status:'completed',last_error:null},date);
  }

  const organizationResource = 'organization/fixture-org';
  const organizationMetric = 'github.daily_metered_cost';
  const start = candidate+'T00:00:00.000Z';
  const end = '2026-11-30T00:00:00.000Z';
  assert.equal(await db.prepare(`SELECT value FROM observations WHERE connection_id=? AND period_start=?
    AND metric_id='github.daily_ai_credit_cost'`).bind(connectionId,start).first('value'),'1000');
  await db.batch([
    db.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
      VALUES (?,'github','Synthetic organization token','connected',?,?)`)
      .bind(organizationId,fixtureNow,Date.parse(fixtureNow)+86_400_000),
    db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,metric_id,grain,scope,reported_cost,completeness,observed_at)
      VALUES (?,?,'github/1','provider_api',?,?,'USD',?,?,?,'daily','account','2000','complete',?)`)
      .bind(organizationId,JSON.stringify([organizationMetric,organizationResource,'USD',start,end]),
        'https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-an-organization',
        null,start,end,organizationMetric,fixtureNow)
  ]);

  const args = {provider:'github',connectionId,date:candidate};
  const anomalyPath = '/api/v1/cost-anomalies';
  const openapi = JSON.parse(await readFile(new URL('../../../docs/openapi.json',import.meta.url),'utf8'));
  const schema = openapi.paths[anomalyPath].get.responses['200'].content['application/json'].schema;
  const validate = new AjvJsonSchemaValidator().getValidator({...schema,components:openapi.components});
  const api = selection => anomalyPath+'?'+new URLSearchParams(selection);
  const read = async (selection = args) => {
    const response = await request(api(selection),{headers:{cookie,accept:'application/json'}});
    if (response.status !== 200) assert.equal(response.status,200,await response.text());
    const payload = await response.json();
    const checked = validate(payload);
    assert.ok(checked.valid,checked.errorMessage);
    return payload.data;
  };
  const mcp = async selection => {
    const response = await request('/mcp',{method:'POST',
      headers:{cookie,origin,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:3,method:'tools/call',
        params:{name:'get_cost_anomalies',arguments:selection}})});
    assert.equal(response.status,200);
    return (await response.json()).result;
  };
  const reviewPath = (date = candidate) => '/costs?'+new URLSearchParams({
    githubAnomaly:'1',githubConnection:connectionId,githubDate:date
  })+'#github-cost-anomaly-title';
  const browser = async path => {
    const response = await request(path,{headers:{cookie,accept:'text/html'}});
    assert.equal(response.status,200,path);
    return response.text();
  };
  const savedState = async () => (await db.batch([
    db.prepare('SELECT count(*) AS count FROM fixture_github_requests'),
    db.prepare('SELECT * FROM queue_budget ORDER BY day'),
    progress,
    db.prepare('SELECT * FROM cost_records WHERE connection_id=? ORDER BY source_record_key').bind(connectionId),
    db.prepare('SELECT * FROM github_cost_product_receipts WHERE connection_id=? ORDER BY source_record_key').bind(connectionId),
    db.prepare('SELECT count(*) AS count FROM cost_anomaly_incidents'),
    db.prepare('SELECT count(*) AS count FROM notification_outbox')
  ])).map(result => result.results);
  const before = await savedState();
  const {series,...report} = await read();
  assert.deepEqual(report,{provider:'github',date:candidate,sourceRef:githubPersonalSummaryUrl,
    state:'assessed',connection:{id:connectionId,label}});
  assert.equal(series.length,1);
  const [account] = series;
  assert.equal(account.receiptState,'comparable');
  assert.equal(account.observedAt,fixtureNow);
  assert.deepEqual(account.assessment,{
    date:candidate,currency:'USD',kind:'spike',reason:'thresholds_exceeded',
    thresholds:{minimumAbsoluteIncrease:'1',minimumRelativeIncreaseBps:5000},
    observed:'12.000000000000000003',expected:'2.000000000000000001',delta:'10.000000000000000002',mad:'0',
    baseline:{start:'2026-11-01',end:candidate,usableDays:8},
    evidence:[{date:candidate,amount:'12.000000000000000003'}]
  });
  assert.deepEqual(account.readings.map(({date,amount})=>[date,amount]),[
    [zero,'0'],
    ...[20,21,22,23,24,25,26].map(day=>['2026-11-'+day,'2.000000000000000001']),
    [candidate,'12.000000000000000003']
  ]);
  assert.equal(account.details.state,'ready');
  const {products} = account.details;
  assert.deepEqual([products.present,products.comparable,products.anomalous],[3,2,1]);
  assert.deepEqual(products.findings.map(({id,label,assessment})=>[id,label,assessment.kind,assessment.delta]),
    [['product/actions','Actions','spike','10.000000000000000002']]);
  assert.deepEqual((await mcp(args)).structuredContent.data,{...report,series});

  const [negative] = (await read({...args,date:adjustment})).series;
  assert.equal(negative.receiptState,'adjustment');
  assert.equal(negative.assessment.reason,'excluded_adjustment');
  for (const [date,state,observed,reason] of [
    [zero,'comparable','0','insufficient_baseline'],
    [partial,'partial',null,'missing_candidate'],
    [empty,'empty',null,'missing_candidate'],
    [missing,'missing',null,'missing_candidate']
  ]) {
    const [day] = (await read({...args,date})).series;
    assert.deepEqual([day.receiptState,day.assessment.observed,day.assessment.reason],[state,observed,reason],date);
  }
  const organization = await read({...args,connectionId:organizationId});
  assert.equal(organization.state,'no_connection');
  assert.deepEqual(organization.series,[]);
  const fallback = await read({provider:'github',connectionId});
  assert.equal(fallback.date,'2026-12-02');
  assert.deepEqual(fallback,await read({...args,date:'2026-12-02'}));
  assert.equal((await request(api(args))).status,401);
  const invalid = {...args,date:'2026-12-03'};
  assert.equal((await request(api(invalid),{headers:{cookie,accept:'application/json'}})).status,400);
  assert.equal((await mcp(invalid)).isError,true);

  const unopened = await browser('/costs');
  const launcher = unopened.match(/<a\b[^>]*data-github-anomaly-link[^>]*>/)?.[0];
  assert.match(launcher ?? '',/data-sveltekit-preload-data="false"/);
  const href = launcher.match(/\bhref="([^"]+)"/)?.[1];
  assert.ok(href);
  const launchUrl = new URL(href.replaceAll('&amp;','&'),new URL('/costs',origin));
  assert.equal(launchUrl.pathname,'/costs');
  assert.equal(launchUrl.searchParams.get('githubAnomaly'),'1');
  assert.equal(launchUrl.hash,'#github-cost-anomaly-title');
  assert.doesNotMatch(unopened,/data-github-cost-anomaly=/);
  const html = await browser(reviewPath());
  assert.match(html,/id="github-cost-anomaly-title"/);
  assert.match(html,/data-github-cost-anomaly="assessed"/);
  assert.match(html,/data-github-anomaly-receipt="comparable"/);
  assert.match(html,/data-github-anomaly-reason="thresholds_exceeded"/);
  assert.match(html,/data-github-anomaly-readings/);
  assert.match(html,/data-github-anomaly-details="ready"/);
  assert.match(html,/data-github-anomaly-product="product\/actions"/);
  assert.match(html,/12\.000000000000000003/);
  assert.match(await browser(reviewPath(empty)),/data-github-anomaly-receipt="empty"/);
  assert.deepEqual(await savedState(),before);

  const mismatch = await db.prepare(`UPDATE github_cost_product_receipts SET details=?
    WHERE connection_id=? AND source_record_key IN (SELECT source_record_key FROM cost_records
      WHERE connection_id=? AND charge_period_start='2026-11-26T00:00:00.000Z')`)
    .bind(JSON.stringify([['product/actions','Actions','999']]),connectionId,connectionId).run();
  assert.equal(mismatch.meta.changes,1);
  const [unreconciled] = (await read()).series;
  assert.deepEqual(unreconciled.assessment,account.assessment);
  assert.deepEqual(unreconciled.details,{state:'unavailable',products:null});
}

async function assertCostChanges(db, request, cookie, origin) {
  const connectionId = await db.prepare("SELECT id FROM connections WHERE label='Personal product comparison'").first('id');
  assert.ok(connectionId);
  const receipts = db.prepare(`SELECT m.reported_cost AS amount FROM cost_records m JOIN github_cost_product_receipts p
    ON p.connection_id=m.connection_id AND p.source_record_key=m.source_record_key AND p.observed_at=m.observed_at
    WHERE m.connection_id=? ORDER BY m.charge_period_start`).bind(connectionId);
  async function waitForReceipts(count) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const {results} = await receipts.all();
      if (results.length === count) return results.map(({amount})=>amount);
      await delay(100);
    }
    assert.fail('GitHub personal products were not stored for ' + count + ' closed days');
  }
  assert.deepEqual(await waitForReceipts(1),['3.5']);
  const history = await request('/connections/'+connectionId+'?/history',{
    method:'POST',headers:{cookie,origin,accept:'text/html'},
    body:new URLSearchParams({from:'2026-12-01',to:'2026-12-01'})
  });
  assert.equal(history.status,200);
  assert.deepEqual(await waitForReceipts(2),['1.25','3.5']);

  const api = '/api/v1/cost-changes?provider=github&period=day';
  const scope = '&connectionId='+connectionId;
  const jsonHeaders = {cookie,accept:'application/json'};
  const unscoped = await request(api,{headers:jsonHeaders});
  assert.equal(unscoped.status,200);
  assert.equal((await unscoped.json()).data.state,'ambiguous_scope');
  const openapi = JSON.parse(await readFile(new URL('../../../docs/openapi.json',import.meta.url),'utf8'));
  const schema = openapi.paths['/api/v1/cost-changes'].get.responses['200'].content['application/json'].schema;
  const validate = new AjvJsonSchemaValidator().getValidator({...schema,components:openapi.components});
  const read = async () => {
    const response = await request(api+scope,{headers:jsonHeaders});
    assert.equal(response.status,200);
    const envelope = await response.json();
    const validation = validate(envelope);
    assert.ok(validation.valid,validation.errorMessage);
    return envelope.data;
  };
  const data = await read();
  assert.equal(data.state,'ready');
  const [comparison] = data.comparisons;
  assert.deepEqual([comparison.currency,comparison.previous,comparison.current,comparison.delta],['USD','1.25','3.5','2.25']);
  assert.deepEqual(comparison.services.items.map(({label,previous,current,delta})=>[label,previous,current,delta]),
    [['Actions','0','4','4'],['Packages','1.25','-0.5','-1.75']]);
  assert.deepEqual(comparison.services.residual,{previous:'0',current:'0',delta:'0'});
  assert.deepEqual(comparison.githubSpendDrivers,{
    state:'ready',volumeEffect:'2',rateEffect:'3',discountEffect:'-1',residual:'-1.75',skuCount:2,more:false,
    items:[
      {product:'Actions',sku:'actions_linux',unit:'minutes',previous:'0',current:'4',delta:'4',
        volumeEffect:'2',rateEffect:'3',discountEffect:'-1',residual:'0',
        previousQuantity:'10',currentQuantity:'30',previousRate:'0.1',currentRate:'0.2'},
      {product:'Packages',sku:'packages_storage',unit:'gb-hours',previous:'1.25',current:'-0.5',delta:'-1.75',
        volumeEffect:null,rateEffect:null,discountEffect:null,residual:'-1.75',
        previousQuantity:null,currentQuantity:null,previousRate:null,currentRate:null}
    ]
  });

  const mcp = await request('/mcp',{method:'POST',
    headers:{cookie,origin,'content-type':'application/json',accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',
      params:{name:'get_cost_changes',arguments:{provider:'github',period:'day',connectionId}}})});
  assert.equal(mcp.status,200);
  assert.deepEqual((await mcp.json()).result.structuredContent.data,data);
  const page = await request('/costs/changes?provider=github&period=day'+scope,{headers:{cookie,accept:'text/html'}});
  assert.equal(page.status,200);
  const html = await page.text();
  assert.match(html,/name="connectionId"/);
  assert.match(html,/Actions/);
  assert.match(html,/Packages/);
  assert.match(html,/data-github-spend-drivers="ready"/);
  assert.match(html,/actions_linux/);
  const invalid = await request('/costs/changes?provider=github&period=day'+scope+'&connectionId=invalid',
    {headers:{cookie,accept:'text/html'}});
  assert.equal(invalid.status,200);
  const invalidHtml = await invalid.text();
  assert.match(invalidHtml,/Check the submitted values and try again/);
  assert.doesNotMatch(invalidHtml,/data-cost-change-focus|<th scope="row">Actions/);

  await db.prepare(`UPDATE github_cost_product_receipts SET sku_evidence=NULL WHERE connection_id=? AND source_record_key IN (
    SELECT source_record_key FROM cost_records WHERE connection_id=? AND charge_period_start='2026-12-01T00:00:00.000Z')`)
    .bind(connectionId,connectionId).run();
  const [olderReceipt] = (await read()).comparisons;
  assert.equal(olderReceipt.delta,comparison.delta);
  assert.deepEqual(olderReceipt.services,comparison.services);
  assert.deepEqual(olderReceipt.githubSpendDrivers,{state:'unavailable'});

  await db.prepare(`DELETE FROM github_cost_product_receipts WHERE connection_id=? AND source_record_key IN (
    SELECT source_record_key FROM cost_records WHERE connection_id=? AND charge_period_start='2026-12-01T00:00:00.000Z')`)
    .bind(connectionId,connectionId).run();
  const [{delta,services}] = (await read()).comparisons;
  assert.equal(delta,'2.25');
  assert.deepEqual(services.items,[]);
}
