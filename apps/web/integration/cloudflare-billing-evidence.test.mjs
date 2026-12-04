import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { digestToken, encryptCredentials } from '../../../packages/core/src/security.ts';

const { parse } = createRequire(import.meta.resolve('@sveltejs/kit/package.json'))('devalue');
const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const token = () => randomBytes(32).toString('base64url');
const connectionId = 'be930000-0000-4000-8000-000000000001';
const accountId = 'a'.repeat(32);
const apiKey = 'synthetic-cloudflare-billing-token';
const rawValue = 'synthetic-private-provider-field';
const path = '/connections/' + connectionId + '/cloudflare-billing';
const accountPath = '/client/v4/accounts/' + accountId;
const creditsRequest = {method: 'GET', url: 'https://api.cloudflare.com' + accountPath + '/billing/credits'};
const registrarCursor = 'registrar-fixture+/=continuation';
const registrarUrl = 'https://api.cloudflare.com' + accountPath + '/registrar/registrations?per_page=50&sort_by=name';
const quotaKey = 'admin:cloudflare-billing-evidence';
const zoneId = '1'.repeat(32);
const otherZoneId = '2'.repeat(32);
const zoneSubscriptionId = 'd'.repeat(32);
const zonePath = '/client/v4/zones/' + zoneId;
const zoneList = {method:'GET',url:'https://api.cloudflare.com/client/v4/zones'};
const zoneDetails = {method:'GET',url:'https://api.cloudflare.com' + zonePath};
const zoneSubscription = {method:'GET',url:zoneDetails.url + '/subscription'};
const accountSubscription = {method:'GET',url:'https://api.cloudflare.com' + accountPath + '/subscriptions/' + zoneSubscriptionId};
const r2SubscriptionId = 'SYNTHETICR2SUBSCRIPTION';
const usageRequest = {method:'GET',url:'https://api.cloudflare.com' + accountPath + '/billable-usage'};
const usageInfoRequest = {method:'GET',url:usageRequest.url + '/info'};
const r2TermRequest = {method:'GET',url:'https://api.cloudflare.com' + accountPath + '/subscriptions/' + r2SubscriptionId};
const closedDay = Date.parse(new Date().toISOString().slice(0,10));
const r2Start = new Date(closedDay - 2 * 86_400_000).toISOString();
const r2Through = new Date(closedDay - 86_400_000).toISOString();
const r2End = new Date(closedDay + 28 * 86_400_000).toISOString();
const r2Anchor = '2025-02-03T00:00:00.000Z';

function fixtureWorker(entry) {
  return `
    import worker from ${JSON.stringify('./' + basename(entry))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const database = new AsyncLocalStorage();
    export default {
      ...worker,
      fetch(request, env, ctx) {
        const recordQueueWrite = () => env.DB.prepare('INSERT INTO fixture_queue_writes DEFAULT VALUES').run();
        const fixtureEnv = {...env, COLLECT_QUEUE: {send: recordQueueWrite, sendBatch: recordQueueWrite}};
        return database.run(env.DB, () => worker.fetch(request, fixtureEnv, ctx));
      }
    };
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const db = database.getStore();
      await db.prepare('INSERT INTO fixture_requests VALUES (?, ?)').bind(request.method, url.href).run();
      const endpoint = url.pathname.slice(${accountPath.length});
      if (request.method !== 'GET' || url.origin !== 'https://api.cloudflare.com' ||
          request.headers.get('authorization') !== ${JSON.stringify('Bearer ' + apiKey)}) {
        throw new Error('Unexpected upstream billing request in Worker fixture');
      }
      if (url.pathname === '/client/v4/zones') {
        const page = Number(url.searchParams.get('page'));
        if (url.searchParams.get('account.id') !== ${JSON.stringify(accountId)} ||
            url.searchParams.get('order') !== 'name' || url.searchParams.get('direction') !== 'asc' ||
            url.searchParams.get('type') !== 'full,partial,secondary,internal' || url.searchParams.get('per_page') !== '50' ||
            ![1,2].includes(page)) throw new Error('Unexpected zone inventory request');
        const account = {id:${JSON.stringify(accountId)},name:${JSON.stringify(rawValue)}};
        const result = page === 1 ? [{id:${JSON.stringify(zoneId)},name:'a-zone.example',status:'active',type:'full',account},
          ...Array.from({length:49},(_,index)=>({id:(index+10).toString(16).padStart(32,'0'),
            name:'b-zone-'+String(index).padStart(2,'0')+'.example',status:'active',type:'full',account}))]
          : [{id:${JSON.stringify(otherZoneId)},name:'z-zone.example',status:'active',type:'internal',account}];
        return Response.json({success:true,errors:[],result,result_info:{page,per_page:50,count:result.length,total_pages:2}});
      }
      if (url.href === ${JSON.stringify(zoneDetails.url)}) {
        const {mode} = await db.prepare('SELECT mode FROM fixture_upstream').first();
        if (mode === 'zone-transferred-during-read') {
          await db.prepare('UPDATE connections SET generation = generation + 1 WHERE id = ?').bind(${JSON.stringify(connectionId)}).run();
        }
        return Response.json({success:true,errors:[],result:{id:${JSON.stringify(zoneId)},name:'a-zone.example',status:'active',
          type:'full',account:{id:mode === 'zone-transferred' ? 'b'.repeat(32) : ${JSON.stringify(accountId)}}}});
      }
      if (url.href === ${JSON.stringify(zoneSubscription.url)} || url.href === ${JSON.stringify(accountSubscription.url)}) {
        const {mode} = await db.prepare('SELECT mode FROM fixture_upstream').first();
        if (mode === 'zone-no-subscription' && url.href === ${JSON.stringify(zoneSubscription.url)}) {
          return Response.json({success:false,errors:[{code:1207,message:${JSON.stringify(rawValue)}}],result:null},{status:404});
        }
        if (mode === 'zone-no-match' && url.href === ${JSON.stringify(accountSubscription.url)}) {
          return Response.json({success:false,errors:[{code:10000,message:${JSON.stringify(rawValue)}}],result:null},{status:404});
        }
        if (mode === 'zone-denied') return Response.json({success:false,errors:[{message:${JSON.stringify(rawValue)}}]},{status:403});
        return new Response('{"success":true,"errors":[],"result":{"id":"' + ${JSON.stringify(zoneSubscriptionId)} +
          '","price":123.00000000000000001,"currency":"USD","state":"Paid","frequency":"monthly",' +
          '"current_period_start":"2026-12-01T00:00:00Z","current_period_end":"2027-01-01T00:00:00Z",' +
          '"rate_plan":{"id":"pro","currency":"USD","externally_managed":false,"is_contract":false},' +
          '"private_field":"' + ${JSON.stringify(rawValue)} + '"}}',{headers:{'content-type':'application/json'}});
      }
      if (!url.pathname.startsWith(${JSON.stringify(accountPath + '/')})) {
        throw new Error('Unexpected upstream billing path in Worker fixture');
      }
      if ([${JSON.stringify(usageInfoRequest.url)},${JSON.stringify(usageRequest.url)},${JSON.stringify(r2TermRequest.url)}].includes(url.href)) {
        const {mode} = await db.prepare('SELECT mode FROM fixture_upstream').first();
        if (url.href === ${JSON.stringify(usageInfoRequest.url)}) {
          if (mode === 'r2-throttle') return Response.json({success:false,errors:[{message:${JSON.stringify(rawValue)}}]},
            {status:429,headers:{'retry-after':'90'}});
          const subscription = {id:${JSON.stringify(r2SubscriptionId)},billing_cycle_anchor_timestamp:${JSON.stringify(r2Anchor)},
            start_timestamp:${JSON.stringify(r2Anchor)},private_field:${JSON.stringify(rawValue)}};
          return Response.json({success:true,errors:[],result:{covered:mode !== 'r2-uncovered',
            subscriptions:mode === 'r2-uncovered' ? [] : mode === 'r2-ambiguous' ? [subscription,{...subscription,id:'OTHER-R2-FIXTURE'}] : [subscription]}});
        }
        if (url.href === ${JSON.stringify(usageRequest.url)}) {
          const rows = [{ServiceName:'R2 Standard Class A Operations',ConsumedUnit:'requests',ConsumedQuantity:145},
            {ServiceName:'R2 Standard Class B Operations',ConsumedUnit:'requests',ConsumedQuantity:0}];
          return Response.json({success:true,errors:[],result:rows.map(row=>({
            ...row,BillingAccountId:mode === 'r2-other-account' ? 'b'.repeat(32) : ${JSON.stringify(accountId)},
            ChargeCategory:'Usage',ChargeClass:null,BillingCurrency:'USD',SubscriptionId:${JSON.stringify(r2SubscriptionId)},
            BillingPeriodStart:${JSON.stringify(r2Start)},ChargePeriodStart:${JSON.stringify(r2Start)},
            ChargePeriodEnd:${JSON.stringify(r2Through)},BillingAccountName:${JSON.stringify(rawValue)}
          }))});
        }
        if (mode === 'r2-term-missing') return Response.json({success:false,errors:[],result:null},{status:404});
        return Response.json({success:true,errors:[],result:{id:${JSON.stringify(r2SubscriptionId)},state:'Paid',frequency:'monthly',
          current_period_start:mode === 'r2-newer-term' ? ${JSON.stringify(r2Through)} : ${JSON.stringify(r2Start)},
          current_period_end:${JSON.stringify(r2End)},private_field:${JSON.stringify(rawValue)}}});
      }
      if (endpoint === '/billing/history' && url.search === '?per_page=50&page=2') {
        return Response.json({success: true, result: [{id: 'synthetic-history', amount: 4, currency: 'CAD'}]});
      }
      if (endpoint === '/subscriptions' && url.search === '?per_page=50&page=1') {
        return Response.json({success: true, result: [{
          id: 'fixturesubscription', price: 9, rate_plan: {id: 'fixtureplan', currency: 'USD'}, frequency: 'monthly'
        }]});
      }
      if (endpoint === '/registrar/registrations') {
        const cursor = url.searchParams.get('cursor');
        if (url.searchParams.get('per_page') !== '50' || url.searchParams.get('sort_by') !== 'name' ||
            (cursor !== null && cursor !== ${JSON.stringify(registrarCursor)})) throw new Error('Unexpected Registrar request');
        const state = await db.prepare('SELECT mode FROM fixture_upstream').first();
        if (state.mode === 'registrar-throttle') return Response.json({errors:[{message:${JSON.stringify(rawValue)}}]}, {
          status:429,headers:{'retry-after':'90'}
        });
        if (state.mode === 'registrar-invalid-cursor') return Response.json({
          success:false,errors:[{code:10000,message:'Invalid pagination cursor'}]
        },{status:400});
        const result = [{
          domain_name: cursor ? 'z-pending.example' : 'a-renewal.example',
          status: cursor ? 'registration_pending' : 'active',
          created_at:'2026-04-16T09:00:00Z',expires_at:cursor ? null : '2027-06-15T13:00:00Z',
          auto_renew:cursor === null,locked:true,privacy_mode:'redaction',
          registrant_contact:{email:${JSON.stringify(rawValue)}}
        }];
        return Response.json({success:true,errors:[],result,result_info:{count:1,per_page:50,cursor:cursor ? '' : ${JSON.stringify(registrarCursor)}}});
      }
      if ((endpoint !== '/billing/unpaid-invoice' && endpoint !== '/billing/credits') || url.search) {
        throw new Error('Unexpected fixture source or page');
      }
      const state = await db.prepare('SELECT mode, replacement FROM fixture_upstream').first();
      if (state.mode === 'throttle') return Response.json({errors: [{message: ${JSON.stringify(rawValue)}}]}, {
        status: 429, headers: {'retry-after': '120'}
      });
      if (endpoint === '/billing/credits') {
        return Response.json({success: true, result: {
          has_record: state.mode !== 'credits-none', eligible: true, currency: 'EUR',
          confirmed_balance_cents: 0, original_amount_cents: 120005, days_remaining: 12, percent_consumed: 37.5,
          valid_from: '2026-11-01T00:00:00Z', valid_to: '2026-12-16T00:00:00Z',
          projected_depletion_date: '2026-12-11T00:00:00Z', private_field: ${JSON.stringify(rawValue)}
        }});
      }
      if (state.mode === 'empty') return Response.json({success: true, result: {invoices: []}});
      if (state.mode === 'replace') await db.prepare('UPDATE credentials SET encrypted = ? WHERE connection_id = ?')
        .bind(state.replacement, ${JSON.stringify(connectionId)}).run();
      if (state.mode === 'revoke') await db.prepare("UPDATE workspace_members SET status = 'suspended' WHERE id = 'admin'").run();
      return Response.json({success: true, result: {invoices: [{
        id: 'synthetic-row', invoice_id: 'synthetic-invoice', currency: 'USD', amount_to_pay: 23.75,
        payment_details: ${JSON.stringify(rawValue)}
      }]}});
    };
  `;
}

test('Cloudflare billing evidence is read explicitly by administrators and stays outside accounting', {timeout: 60_000}, async () => {
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-cloudflare-billing-'));
  const bundle = join(root, 'worker');
  const configPath = join(root, 'wrangler.json');
  const fixture = join(bundle, 'billing-fixture.mjs');
  await cp(dirname(built), bundle, {recursive: true, filter: file => !basename(file).startsWith('.dev.vars')});
  await writeFile(fixture, fixtureWorker(config.main));
  config.main = fixture;
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  const setupToken = token();
  const encryptionKey = token();
  await writeFile(configPath, JSON.stringify(config));
  const server = createTestHarness({
    root, workers: [{configPath, secrets: {SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: encryptionKey}}]
  });
  try {
    const base = (await server.listen()).url.origin;
    const {DB} = await server.getWorker().getEnv();
    for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(name, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    const request = (target, options) => server.fetch(new URL(target, base).href, {redirect: 'manual', ...options});
    const setup = await request('/setup', {
      method: 'POST', headers: {origin: base, accept: 'text/html'},
      body: new URLSearchParams({setupToken, password: token(), locale: 'en', timeZone: 'UTC', displayCurrency: 'USD'})
    });
    assert.equal(setup.status, 303);
    const ownerCookie = setup.headers.getSetCookie().find(line => line.startsWith('finopsdeck_session=')).split(';', 1)[0];
    const now = new Date().toISOString();
    const encrypted = await encryptCredentials(encryptionKey, connectionId, {accountId, apiKey});
    const replacement = await encryptCredentials(encryptionKey, connectionId, {accountId, apiKey: token()});
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_requests (method TEXT NOT NULL, url TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_queue_writes (id INTEGER PRIMARY KEY)'),
      DB.prepare('CREATE TABLE fixture_upstream (mode TEXT NOT NULL, replacement TEXT NOT NULL)'),
      DB.prepare('INSERT INTO fixture_upstream VALUES (?, ?)').bind('empty', replacement),
      DB.prepare(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at)
        VALUES (?, 'cloudflare', 'Billing evidence fixture', 'connected', ?, ?),
               ('other-provider', 'openai', 'Other provider', 'connected', ?, ?)`)
        .bind(connectionId, now, Date.now() + 60_000, now, Date.now() + 60_000),
      DB.prepare('INSERT INTO credentials (connection_id, encrypted) VALUES (?, ?), (?, ?)')
        .bind(connectionId, encrypted, 'other-provider', encrypted)
    ]);
    async function session(role) {
      const sessionToken = token();
      const hash = await digestToken(sessionToken);
      await DB.batch([
        DB.prepare(`INSERT INTO workspace_members (id, role, status, locale, time_zone, display_currency, created_at)
          VALUES (?, ?, 'active', 'en', 'UTC', 'USD', ?)`).bind(role, role, now),
        DB.prepare('INSERT INTO workspace_member_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)')
          .bind(hash, role, Date.now() + 60_000)
      ]);
      return 'finopsdeck_session=' + sessionToken;
    }
    const viewerCookie = await session('viewer');
    const adminCookie = await session('admin');
    const get = (url, cookie = ownerCookie) => request(url, {headers: {cookie, accept: 'text/html'}});
    const action = (body = {source: 'unpaid', page: '1'},
      {cookie = ownerCookie, origin = base, query = '?/read', url = path, enhanced = true} = {}) =>
      request(url + query, {
        method: 'POST', body: new URLSearchParams(body),
        headers: {origin, cookie, ...(enhanced ? {accept: 'application/json', 'x-sveltekit-action': 'true'} : {accept: 'text/html'})}
      });
    const requests = async () => (await DB.prepare('SELECT method, url FROM fixture_requests ORDER BY rowid').all()).results;
    const posted = async (response, type, status) => {
      const data = await response.json();
      assert.equal(data.type, type);
      assert.equal(data.status, status);
      return parse(data.data);
    };
    const expireLocalQuota = () => DB.prepare('UPDATE login_attempts SET window_start = 0 WHERE key = ?').bind(quotaKey).run();
    const mode = name => DB.prepare('UPDATE fixture_upstream SET mode = ?').bind(name).run();
    const creditsForm = {source: 'credits', page: '1'};

    const screen = await get(path + '?source=history&page=2');
    assert.equal(screen.status, 200);
    assert.match(screen.headers.get('cache-control'), /no-store/);
    assert.match(await screen.text(), /Billing evidence fixture/);
    assert.equal((await get(path, adminCookie)).status, 200);
    assert.equal((await get(path, viewerCookie)).status, 403);
    assert.equal((await get(path + '?source=credits&page=1', adminCookie)).status, 200);
    assert.equal((await get(path + '?source=credits&page=1', viewerCookie)).status, 403);
    assert.equal((await get(path, '')).status, 303);
    assert.equal((await get('/connections/other-provider/cloudflare-billing')).status, 404);
    for (const source of ['/connections/' + connectionId, '/dashboards/cloudflare?connection=' + connectionId]) {
      const href = 'href="' + path + '"';
      assert.ok((await (await get(source)).text()).includes(href), source);
      assert.ok(!(await (await get(source, viewerCookie)).text()).includes(href), source);
    }
    assert.equal((await action(undefined, {cookie: viewerCookie})).status, 403);
    assert.equal((await action(creditsForm, {cookie: viewerCookie})).status, 403);
    assert.equal((await action(undefined, {origin: 'https://untrusted.example'})).status, 403);
    assert.equal((await action(undefined, {url: '/connections/other-provider/cloudflare-billing'})).status, 404);
    for (const body of [
      {source: 'unpaid', page: '2'}, {source: 'invoice', page: '1'}, {source: 'history', page: '1.0'},
      {...creditsForm, page: '2'},
      {source: 'history', page: '10001'}, {source: 'history', page: '1', unknown: 'x'},
      [['source', 'unpaid'], ['page', '1'], ['page', '1']]
    ]) {
      assert.equal((await posted(await action(body), 'failure', 400)).error, 'cloudflareBilling.invalidRequest');
    }
    for (const query of ['?/read&/read', '?/read&source=history', '?/read=value']) {
      assert.equal((await action(undefined, {query})).status, 400);
    }
    await DB.prepare("UPDATE connections SET status = 'paused' WHERE id = ?").bind(connectionId).run();
    assert.equal((await get(path)).status, 404);
    assert.equal((await action()).status, 404);
    await DB.prepare("UPDATE connections SET status = 'connected' WHERE id = ?").bind(connectionId).run();
    assert.deepEqual(await requests(), []);

    const localState = async () => {
      const rows = await DB.batch([
        DB.prepare('SELECT * FROM connections ORDER BY id'),
        DB.prepare('SELECT * FROM observations'),
        DB.prepare('SELECT * FROM cost_records'),
        DB.prepare('SELECT * FROM invoice_import_batches'),
        DB.prepare('SELECT * FROM queue_budget'),
        DB.prepare('SELECT * FROM fixture_queue_writes')
      ]);
      return rows.map(result => result.results);
    };
    const prior = await localState();
    const empty = await action(undefined, {cookie: adminCookie});
    assert.match(empty.headers.get('cache-control'), /no-store/);
    const opened = await posted(empty, 'success', 200);
    assert.deepEqual([opened.source, opened.page, opened.report.rows], ['unpaid', 1, []]);
    assert.ok(Number.isFinite(Date.parse(opened.observedAt)));
    assert.deepEqual(await requests(), [
      {method: 'GET', url: 'https://api.cloudflare.com' + accountPath + '/billing/unpaid-invoice'}
    ]);
    await mode('invoice');
    const invoice = await action();
    const responseText = await invoice.clone().text();
    const evidence = await posted(invoice, 'success', 200);
    assert.equal(evidence.report.rows.length, 1);
    assert.match(responseText, /synthetic-invoice/);
    for (const value of [apiKey, encrypted, rawValue]) assert.ok(!responseText.includes(value));
    const history = await posted(await action({source: 'history', page: '2'}), 'success', 200);
    assert.deepEqual([history.source, history.page, history.report.rows[0].id], ['history', 2, 'synthetic-history']);
    const subscriptions = await posted(await action({source: 'subscriptions', page: '1'}), 'success', 200);
    assert.deepEqual([subscriptions.source, subscriptions.page, subscriptions.report.rows[0].id],
      ['subscriptions', 1, 'fixturesubscription']);
    const beforeCredits = (await requests()).length;
    const creditsRead = await action(creditsForm, {cookie: adminCookie});
    assert.match(creditsRead.headers.get('cache-control'), /no-store/);
    const creditsText = await creditsRead.clone().text();
    const credits = await posted(creditsRead, 'success', 200);
    assert.equal(credits.source, 'credits');
    assert.equal(credits.page, 1);
    assert.deepEqual(credits.report, {
      source: 'credits', page: 1, hasNext: false,
      credits: {
        hasRecord: true, eligible: true, currency: 'EUR', confirmedBalance: '0', originalAmount: '1200.05',
        daysRemaining: '12', percentConsumed: '37.5', validFrom: '2026-11-01T00:00:00.000Z',
        validTo: '2026-12-16T00:00:00.000Z', projectedDepletionAt: '2026-12-11T00:00:00.000Z'
      }
    });
    assert.deepEqual((await requests()).slice(beforeCredits), [creditsRequest]);
    for (const value of [apiKey, encrypted, rawValue]) assert.ok(!creditsText.includes(value));
    const browserRead = await action(undefined, {enhanced: false});
    assert.equal(browserRead.status, 200);
    assert.match(browserRead.headers.get('cache-control'), /no-store/);
    assert.match(await browserRead.text(), /synthetic-invoice/);
    const rate = await posted(await action(), 'failure', 429);
    assert.equal(rate.error, 'rate_limited');
    assert.ok(Date.parse(rate.retryAt) > Date.now());
    assert.equal((await posted(await action(creditsForm), 'failure', 429)).retryAt, rate.retryAt);
    assert.equal((await requests()).length, 6);
    assert.deepEqual(await localState(), prior);

    await expireLocalQuota();
    await mode('throttle');
    const throttled = await action(creditsForm);
    const throttleText = await throttled.clone().text();
    const retry = await posted(throttled, 'failure', 429);
    assert.equal(retry.error, 'rate_limited');
    assert.ok(Date.parse(retry.retryAt) > Date.now() + 60_000);
    assert.ok(!throttleText.includes(rawValue));
    await expireLocalQuota();
    assert.equal((await posted(await action(), 'failure', 429)).error, 'rate_limited');
    assert.equal((await requests()).length, 7);
    assert.deepEqual((await requests()).at(-1), creditsRequest);

    await DB.prepare('DELETE FROM login_attempts WHERE key = ?').bind(quotaKey + ':' + connectionId + ':0').run();
    await mode('replace');
    const stale = await action();
    const staleText = await stale.clone().text();
    assert.equal((await posted(stale, 'failure', 409)).error, 'credentialsChanged');
    for (const value of [replacement, 'synthetic-invoice', rawValue]) assert.ok(!staleText.includes(value));
    assert.equal((await requests()).length, 8);

    await DB.prepare('UPDATE credentials SET encrypted = ? WHERE connection_id = ?').bind(encrypted, connectionId).run();
    await mode('revoke');
    const revoked = await action(undefined, {cookie: adminCookie});
    assert.equal(revoked.status, 403);
    assert.doesNotMatch(await revoked.text(), /synthetic-invoice/);
    assert.equal((await requests()).length, 9);
    assert.deepEqual(await localState(), prior);

    await mode('credits');
    const creditsBrowser = await action(creditsForm, {enhanced: false});
    assert.equal(creditsBrowser.status, 200);
    const creditsHtml = await creditsBrowser.text();
    assert.match(creditsHtml, /Confirmed balance/);
    assert.match(creditsHtml, /€0\.00/);
    await mode('credits-none');
    const noRecord = await posted(await action(creditsForm), 'success', 200);
    assert.deepEqual(noRecord.report.credits, {
      hasRecord: false, eligible: true, currency: null, confirmedBalance: null, originalAmount: null,
      daysRemaining: null, percentConsumed: null, validFrom: null, validTo: null, projectedDepletionAt: null
    });
    const noRecordBrowser = await action(creditsForm, {enhanced: false});
    assert.equal(noRecordBrowser.status, 200);
    const noRecordHtml = await noRecordBrowser.text();
    assert.match(noRecordHtml, /Cloudflare returned no credit record for this account\./);
    assert.doesNotMatch(noRecordHtml, /Confirmed balance|€0\.00/);
    assert.deepEqual((await requests()).slice(9), [creditsRequest, creditsRequest, creditsRequest]);
    assert.deepEqual(await localState(), prior);

    await expireLocalQuota();
    await mode('registrar');
    const registrarForm = {source:'registrar',page:'1'};
    const beforeRegistrar = (await requests()).length;
    assert.equal((await action(registrarForm,{cookie:viewerCookie})).status,403);
    const registrarRead = await action(registrarForm);
    assert.match(registrarRead.headers.get('cache-control'),/no-store/);
    const registrarText = await registrarRead.clone().text();
    const registrar = await posted(registrarRead,'success',200);
    assert.deepEqual(registrar.report.rows,[{
      domainName:'a-renewal.example',createdAt:'2026-04-16T09:00:00.000Z',expiresAt:'2027-06-15T13:00:00.000Z',
      status:'active',autoRenew:true,locked:true,privacyMode:'redaction'
    }]);
    assert.ok(registrar.report.hasNext && typeof registrar.report.nextPageToken === 'string');
    for (const value of [apiKey,encrypted,rawValue,registrarCursor]) assert.ok(!registrarText.includes(value));
    const continuation = {source:'registrar',page:'2',cursor:registrar.report.nextPageToken};
    assert.deepEqual((await requests()).slice(beforeRegistrar),[{method:'GET',url:registrarUrl}]);

    await DB.prepare("UPDATE workspace_members SET status = 'active' WHERE id = 'admin'").run();
    assert.equal((await posted(await action(continuation,{cookie:adminCookie}),'failure',400)).error,'unsupported_cursor');
    assert.equal((await posted(await action({...continuation,page:'3'}),'failure',400)).error,'unsupported_cursor');
    assert.equal((await posted(await action({...continuation,source:'history'}),'failure',400)).error,'cloudflareBilling.invalidRequest');
    await DB.prepare('UPDATE connections SET generation = generation + 1 WHERE id = ?').bind(connectionId).run();
    assert.equal((await posted(await action(continuation),'failure',400)).error,'unsupported_cursor');
    await DB.prepare('UPDATE connections SET generation = generation - 1 WHERE id = ?').bind(connectionId).run();
    assert.equal((await requests()).length,beforeRegistrar+1);

    const more = await posted(await action(continuation),'success',200);
    assert.equal(more.report.page,2);
    assert.equal(more.report.hasNext,false);
    assert.equal(more.report.nextPageToken,null);
    assert.deepEqual(more.report.rows.map(({domainName,expiresAt,status})=>[domainName,expiresAt,status]),
      [['z-pending.example',null,'registration_pending']]);
    assert.deepEqual((await requests()).at(-1),{method:'GET',url:registrarUrl + '&' + new URLSearchParams({cursor:registrarCursor})});

    const registrarBrowser = await action(registrarForm,{enhanced:false});
    assert.equal(registrarBrowser.status,200);
    const registrarHtml = await registrarBrowser.text();
    assert.match(registrarHtml,/a-renewal\.example/);
    assert.match(registrarHtml,/Auto-renew/);
    const draftBody = {registrarDomain:'a-renewal.example',registrarConnection:connectionId};
    const draftOptions = {url:'/costs/contracts',query:'?/draft',enhanced:false};
    assert.match(registrarHtml,/action="\/costs\/contracts\?\/draft#create-contract"/);
    assert.doesNotMatch(registrarHtml,/href="[^\"]*registrarDomain/);
    assert.equal((await action(draftBody,{...draftOptions,cookie:viewerCookie})).status,403);
    assert.equal((await action({...draftBody,registrarConnection:'other-provider'},draftOptions)).status,400);
    const draftForm = await action(draftBody,draftOptions);
    assert.equal(draftForm.status,200);
    const draftHtml = await draftForm.text();
    assert.match(draftHtml,/name="name"[^>]+value="a-renewal\.example"/);
    assert.match(draftHtml,/name="amount"[^>]+value=""/);
    assert.match(draftHtml,/name="firstRenewalOn"[^>]+value=""/);
    assert.match(draftHtml,/name="startsOn"[^>]+value=""/);
    assert.match(draftHtml,/name="currency"[^>]+value=""/);
    assert.doesNotMatch(draftHtml,/2027-06-15/);
    const longDomain = 'a'.repeat(60) + '.' + 'b'.repeat(50) + '.example';
    const longDraft = await action({...draftBody,registrarDomain:longDomain},draftOptions);
    assert.equal(longDraft.status,200);
    const longDraftHtml = await longDraft.text();
    assert.ok(longDraftHtml.includes(longDomain));
    assert.match(longDraftHtml,/name="name"[^>]+value=""/);
    assert.equal(await DB.prepare('SELECT count(*) AS count FROM fixed_contracts').first('count'),0);
    assert.deepEqual(await localState(),prior);

    await mode('registrar-invalid-cursor');
    const failedRegistrarPage = await action(continuation,{enhanced:false});
    assert.equal(failedRegistrarPage.status,502);
    const failedRegistrarHtml = await failedRegistrarPage.text();
    assert.match(failedRegistrarHtml,/<button type="submit" name="page" value="1"[^>]*>\s*First page\s*<\/button>/);
    assert.doesNotMatch(failedRegistrarHtml,/Invalid pagination cursor/);

    await mode('registrar-throttle');
    const registrarThrottle = await posted(await action(continuation),'failure',429);
    assert.equal(registrarThrottle.error,'rate_limited');
    assert.equal(registrarThrottle.cursor,continuation.cursor);
    assert.ok(Date.parse(registrarThrottle.retryAt) > Date.now()+60_000);

    await DB.prepare('DELETE FROM login_attempts WHERE key = ?').bind(quotaKey + ':' + connectionId + ':0').run();
    await expireLocalQuota();
    await mode('zone-ok');
    const zoneForm = {source:'zones',page:'1'};
    const zoneAction = {query:'?/readZone'};
    const compareAction = {query:'?/compareZone'};
    const beforeZones = (await requests()).length;
    const list = await action(zoneForm);
    const listText = await list.clone().text();
    const {report:inventory} = await posted(list,'success',200);
    assert.equal(inventory.rows.length,50);
    assert.equal(inventory.hasNext,true);
    assert.deepEqual(inventory.rows[0],{id:zoneId,name:'a-zone.example',status:'active',type:'full'});
    for (const value of [apiKey,encrypted,rawValue]) assert.ok(!listText.includes(value));
    const {report:secondPage} = await posted(await action({...zoneForm,page:'2'}),'success',200);
    assert.equal(secondPage.hasNext,false);
    assert.deepEqual(secondPage.rows,[{id:otherZoneId,name:'z-zone.example',status:'active',type:'internal'}]);
    assert.deepEqual((await requests()).slice(beforeZones).map(({method,url})=>({method,url:url.split('?')[0]})),[zoneList,zoneList]);

    const inspect = {zoneToken:inventory.zoneToken,zoneId,page:'1'};
    assert.equal((await action(inspect,{...zoneAction,cookie:viewerCookie})).status,403);
    assert.equal((await action(inspect,{...zoneAction,origin:'https://untrusted.example'})).status,403);
    assert.equal((await action(inspect,{...zoneAction,query:'?/readZone&zone=1'})).status,400);
    assert.equal((await posted(await action(inspect,{...zoneAction,cookie:adminCookie}),'failure',400)).error,'unsupported_cursor');
    assert.equal((await posted(await action({...inspect,zoneId:otherZoneId},zoneAction),'failure',400)).error,'unsupported_cursor');
    assert.equal((await posted(await action({...inspect,page:'2'},zoneAction),'failure',400)).error,'unsupported_cursor');
    assert.equal((await posted(await action({zoneToken:inspect.zoneToken,page:'1'},compareAction),'failure',400)).error,'unsupported_cursor');
    assert.equal((await requests()).length,beforeZones+2);

    const detail = await action(inspect,zoneAction);
    const detailText = await detail.clone().text();
    const {report:zone} = await posted(detail,'success',200);
    assert.equal(zone.zone.name,'a-zone.example');
    assert.deepEqual(zone.subscription,{
      id:zoneSubscriptionId,plan:'pro',state:'Paid',frequency:'monthly',periodStart:'2026-12-01T00:00:00.000Z',
      periodEnd:'2027-01-01T00:00:00.000Z',currency:'USD',amount:'123.00000000000000001',externallyManaged:false,isContract:false
    });
    for (const value of [apiKey,encrypted,rawValue]) assert.ok(!detailText.includes(value));
    const compare = {zoneToken:zone.comparisonToken,page:'1'};
    const {report:same} = await posted(await action(compare,compareAction),'success',200);
    assert.equal(same.zoneName,'a-zone.example');
    assert.equal(same.subscriptionId,zoneSubscriptionId);
    assert.equal(same.subscription.id,zoneSubscriptionId);
    assert.deepEqual((await requests()).slice(beforeZones+2),[zoneDetails,zoneSubscription,accountSubscription]);
    const limited = await posted(await action(inspect,zoneAction),'failure',429);
    assert.equal(limited.zoneToken,inspect.zoneToken);
    assert.deepEqual((await requests()).slice(beforeZones+5),[zoneDetails]);

    await expireLocalQuota();
    await mode('zone-no-match');
    const {report:unknown} = await posted(await action(compare,compareAction),'success',200);
    assert.equal(unknown.subscription,null);
    await mode('zone-transferred');
    const {error:transferred} = await posted(await action(inspect,zoneAction),'failure',502);
    assert.equal(transferred,'invalid_response');
    assert.deepEqual((await requests()).at(-1),zoneDetails);
    await mode('zone-transferred-during-read');
    const staleZone = await posted(await action(inspect,zoneAction),'failure',409);
    assert.equal(staleZone.error,'credentialsChanged');
    assert.deepEqual((await requests()).at(-1),zoneDetails);
    await DB.prepare('UPDATE connections SET generation = generation - 1 WHERE id = ?').bind(connectionId).run();

    await mode('zone-no-subscription');
    const {report:withoutSubscription} = await posted(await action(inspect,zoneAction),'success',200);
    assert.equal(withoutSubscription.subscription,null);
    assert.equal(withoutSubscription.comparisonToken,null);
    await expireLocalQuota();
    await mode('zone-denied');
    const denied = await posted(await action(inspect,zoneAction),'failure',422);
    assert.equal(denied.error,'unauthorized');
    await mode('zone-ok');
    const zoneBrowser = await action(inspect,{...zoneAction,enhanced:false});
    assert.equal(zoneBrowser.status,200);
    const zoneHtml = await zoneBrowser.text();
    assert.match(zoneHtml,/a-zone\.example/);
    assert.match(zoneHtml.replace(/<!--[\s\S]*?-->/g,''),
      /<dt>Quoted price per billing cycle \(USD\)<\/dt>\s*<dd><bdi>\$123\.00000000000000001<\/bdi><\/dd>/);
    assert.match(zoneHtml,/action="\?\/compareZone"/);
    assert.doesNotMatch(zoneHtml,/href="[^"]*zoneId/);
    const inventoryBrowser = await action(zoneForm,{enhanced:false});
    assert.equal(inventoryBrowser.status,200);
    const inventoryHtml = await inventoryBrowser.text();
    assert.equal(inventoryHtml.match(/name="zoneToken"/g)?.length,1);
    assert.equal(inventoryHtml.match(/form="cloudflare-zone-inventory"/g)?.length,50);
    assert.equal(await DB.prepare('SELECT count(*) AS count FROM fixed_contracts').first('count'),0);
    assert.deepEqual(await localState(),prior);

    await expireLocalQuota();
    await mode('r2-ok');
    const r2Form = {source:'r2',page:'1'};
    const beforeR2 = (await requests()).length;
    assert.equal((await action(r2Form,{cookie:viewerCookie})).status,403);
    assert.equal((await action(r2Form,{origin:'https://untrusted.example'})).status,403);
    assert.equal((await posted(await action({...r2Form,page:'2'}),'failure',400)).error,'cloudflareBilling.invalidRequest');
    assert.equal((await requests()).length,beforeR2);
    const r2Read = await action(r2Form);
    const r2Text = await r2Read.clone().text();
    const {report:r2} = await posted(r2Read,'success',200);
    assert.equal(r2.source,'r2');
    assert.deepEqual(r2.review,{
      state:'ready',subscriptionId:r2SubscriptionId,anchor:r2Anchor,periodStart:r2Start,periodEnd:r2End,
      meters:[{id:'class_a',used:'145',through:r2Through},{id:'class_b',used:'0',through:r2Through},
        {id:'storage',used:null,through:null}]
    });
    for (const value of [apiKey,encrypted,rawValue]) assert.ok(!r2Text.includes(value));
    assert.deepEqual((await requests()).slice(beforeR2),[usageInfoRequest,usageRequest,r2TermRequest]);

    await mode('r2-term-missing');
    const {report:withoutTerm} = await posted(await action(r2Form),'success',200);
    assert.equal(withoutTerm.review.periodEnd,null);
    assert.deepEqual(withoutTerm.review.meters,r2.review.meters);
    assert.equal((await posted(await action(r2Form),'failure',429)).error,'rate_limited');
    assert.deepEqual((await requests()).slice(beforeR2+3),[usageInfoRequest,usageRequest,r2TermRequest]);

    await expireLocalQuota();
    for (const [modeName,state] of [['r2-uncovered','notCovered'],['r2-ambiguous','multipleCurrentSubscriptions']]) {
      await mode(modeName);
      const before = (await requests()).length;
      const {report} = await posted(await action(r2Form),'success',200);
      assert.equal(report.review.state,state);
      assert.equal(report.review.periodEnd,null);
      assert.deepEqual((await requests()).slice(before),[usageInfoRequest]);
    }
    await mode('r2-ok');
    const r2Browser = await action(r2Form,{enhanced:false});
    assert.equal(r2Browser.status,200);
    const renderedR2 = await r2Browser.text();
    const renderedTimes = [...renderedR2.matchAll(/<time[^>]*\sdatetime="([^"]+)"/g)].map(match=>match[1]);
    assert.equal(renderedTimes.filter(value=>value === r2Through).length,2);
    assert.equal(renderedTimes.filter(value=>value === r2End).length,1);

    await expireLocalQuota();
    await mode('r2-newer-term');
    const {report:renewed} = await posted(await action(r2Form),'success',200);
    assert.equal(renewed.review.state,'noMeteredPeriod');
    assert.equal(renewed.review.periodStart,null);
    assert.equal(renewed.review.periodEnd,null);
    assert.ok(renewed.review.meters.every(meter=>meter.used === null && meter.through === null));

    await expireLocalQuota();
    await mode('r2-other-account');
    const wrongAccountBefore = (await requests()).length;
    assert.equal((await posted(await action(r2Form),'failure',502)).error,'invalid_response');
    assert.deepEqual((await requests()).slice(wrongAccountBefore),[usageInfoRequest,usageRequest]);
    await mode('r2-throttle');
    const r2Throttled = await posted(await action(r2Form),'failure',429);
    assert.ok(Date.parse(r2Throttled.retryAt)>Date.now()+60_000);
    const afterThrottle = (await requests()).length;
    const repeatedThrottle = await posted(await action(r2Form),'failure',429);
    assert.equal(Date.parse(repeatedThrottle.retryAt),Math.ceil(Date.parse(r2Throttled.retryAt)/1000)*1000);
    assert.equal((await requests()).length,afterThrottle);
    assert.equal(await DB.prepare('SELECT count(*) AS count FROM fixed_contracts').first('count'),0);
    assert.deepEqual(await localState(),prior);
  } finally {
    await server.close();
    await rm(root, {recursive: true, force: true});
  }
});
