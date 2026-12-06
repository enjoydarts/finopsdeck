import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { digestToken } from '../../../packages/core/src/security.ts';

const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const accessKeyId = 'ASIA' + 'X'.repeat(16);
const secretAccessKey = 'x'.repeat(40);
const sessionToken = 'synthetic-session';
const observedAt = '2026-12-04T05:00:00.000Z';
const accountId = '123456789012';
const token = () => randomBytes(32).toString('base64url');
const form = { from: '2026-12-01', to: '2026-12-02', grouping: 'total' };
const s3Import = '/costs/imports/aws';
const selectedRun = 'BILLING_PERIOD=2026-11/20261125-035722.264-0ec59f4a-239a-44dd-a71b-fce260029af4/';
const manifestPath = '/billing-archive/finops/demo/metadata/' + selectedRun + 'demo-Manifest.json';
const partPath = '/billing-archive/finops/demo/data/' + selectedRun + 'demo-00001.csv.gz';
const s3Uri = 's3:/' + manifestPath;
const s3Row = {
  BillingAccountId:'444455556666',BillingAccountType:'Management Account',SubAccountId:'',BillingCurrency:'USD',
  BillingPeriodStart:'2026-11-01T00:00:00Z',BillingPeriodEnd:'2026-12-01T00:00:00Z',
  ChargePeriodStart:'2026-11-01T00:00:00Z',ChargePeriodEnd:'2026-11-02T00:00:00Z',
  InvoiceId:'',ChargeCategory:'Usage',ChargeClass:'',ServiceName:'Amazon EC2',ResourceId:'',
  CapacityReservationStatus:'',x_ServiceCode:'AmazonEC2',BilledCost:'0.12345678901234567',EffectiveCost:'0.01',
  ContractedCost:'0.12',ListCost:'0.2'
};
const s3Manifest = JSON.stringify({
  executionId:'0ec59f4a-239a-44dd-a71b-fce260029af4',
  exportArn:'arn:aws:bcm-data-exports:us-east-1:111122223333:export/demo-12345678-1234-1234-1234-123456789012',
  columns:Object.keys(s3Row).map(name => ({
    name,type:name.endsWith('Cost') ? 'double' : /(?:Start|End)$/.test(name) ? 'timestamp_milliseconds' : 'string'
  })),
  additionalInfo:{rowCount:1},dataFiles:['s3:/' + partPath]
});
const s3Gzip = gzipSync(Object.keys(s3Row).join(',') + '\n' + Object.values(s3Row).join(',') + '\n').toString('base64');

function fixtureWorker(main) {
  return `
    import worker from ${JSON.stringify('./' + basename(main))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const context = new AsyncLocalStorage();
    const ActualDate = Date;
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return context.getStore()?.now_ms ?? ActualDate.now(); }
    };
    const withFixture = name => async (event, env, ctx) => {
      const settings = await env.DB.prepare('SELECT * FROM fixture_aws_cost_explorer').first();
      return context.run({ db: env.DB, ...settings }, () => worker[name](event, env, ctx));
    };
    export default {
      ...worker,
      fetch: withFixture('fetch'),
      queue: withFixture('queue'),
      scheduled: withFixture('scheduled')
    };

    const awsJson = (data, version, init) => new Response(JSON.stringify(data), {
      ...init, headers: { 'content-type': 'application/x-amz-json-' + version, ...init?.headers }
    });
    const amount = value => ({ UnblendedCost: { Amount: value, Unit: 'USD' } });
    const day = (start, end, value, estimated) => ({
      TimePeriod: { Start: start, End: end }, Total: amount(value), Groups: [], Estimated: estimated
    });
    const totals = [day('2026-12-01', '2026-12-02', '0', false),
      day('2026-12-02', '2026-12-03', '-0.000000000000001', true)];
    const services = totals.map((result, index) => ({
      ...result, Total: {},
      Groups: [{ Keys: [index === 0 ? 'Amazon Elastic Compute Cloud - Compute' : 'AWS Support'], Metrics: result.Total }]
    }));

    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const target = request.headers.get('x-amz-target');
      const bodyText = await request.text();
      const { db, mode } = context.getStore();
      await db.prepare('INSERT INTO fixture_aws_requests (url,target,body) VALUES (?,?,?)')
        .bind(request.url, target, bodyText).run();
      const url = new URL(request.url);
      if (url.origin === 'https://s3.us-east-1.amazonaws.com') {
        const path = decodeURIComponent(url.pathname);
        const bytes = path === ${JSON.stringify(manifestPath)} ? new TextEncoder().encode(${JSON.stringify(s3Manifest)})
          : path === ${JSON.stringify(partPath)} ? Uint8Array.fromBase64(${JSON.stringify(s3Gzip)}) : null;
        if (!bytes || request.redirect !== 'manual'
          || !request.headers.get('authorization')?.includes('/us-east-1/s3/aws4_request,')
          || request.headers.get('x-amz-expected-bucket-owner') !== ${JSON.stringify(accountId)}) {
          throw new Error('Unexpected AWS S3 fixture request');
        }
        const headers = {'content-length':String(bytes.length), etag:'"fixture"', 'x-amz-version-id':'mock-version',
          'x-amz-server-side-encryption':'AES256'};
        if (request.method === 'HEAD') return new Response(null,{headers});
        if (request.method !== 'GET' || url.searchParams.get('versionId') !== 'mock-version' ||
          request.headers.get('if-match') !== headers.etag || request.headers.get('range') !== 'bytes=0-' + (bytes.length-1)) {
          throw new Error('S3 GET requires the matching object version, ETag and range');
        }
        return new Response(bytes,{status:206,headers:{...headers,'content-range':'bytes 0-' + (bytes.length-1) + '/' + bytes.length}});
      }
      if (request.method !== 'POST' || request.redirect !== 'manual' ||
          request.headers.get('x-amz-security-token') !== ${JSON.stringify(sessionToken)}) {
        throw new Error('Unexpected AWS request in Cost Explorer fixture');
      }
      if (!request.headers.get('authorization')?.startsWith('AWS4-HMAC-SHA256 Credential=' +
          ${JSON.stringify(accessKeyId)} + '/')) {
        throw new Error('Missing AWS signature in Cost Explorer fixture');
      }
      if (request.url === 'https://freetier.us-east-1.api.aws/') {
        if (target === 'AWSFreeTierService.GetAccountPlanState') {
          return awsJson({ accountId: ${JSON.stringify(accountId)}, accountPlanType: 'FREE',
            accountPlanStatus: 'ACTIVE', accountPlanRemainingCredits: { amount: 25, unit: 'USD' } }, '1.0');
        }
        if (target === 'AWSFreeTierService.GetFreeTierUsage') return awsJson({ freeTierUsages: [] }, '1.0');
      }
      if (request.url !== 'https://ce.us-east-1.amazonaws.com/' ||
          request.headers.get('content-type') !== 'application/x-amz-json-1.1' ||
          !request.headers.get('authorization')?.includes('/us-east-1/ce/aws4_request,') ||
          target !== 'AWSInsightsIndexService.GetCostAndUsage') {
        throw new Error('Unexpected upstream request in Cost Explorer fixture');
      }
      const body = JSON.parse(bodyText);
      if (mode === 'throttled') {
        return awsJson({ __type: 'LimitExceededException', Message: 'synthetic upstream detail' }, '1.1',
          { status: 429, headers: { 'Retry-After': '120' } });
      }
      if (mode === 'unended') {
        return awsJson({ GroupDefinitions: body.GroupBy ?? [], ResultsByTime: [],
          NextPageToken: String(Number(body.NextPageToken ?? 0) + 1) }, '1.1');
      }
      if (mode === 'comparison') {
        if (body.TimePeriod.Start !== '2026-10-01' || body.TimePeriod.End !== '2026-12-01' ||
            body.Granularity !== 'DAILY' || body.GroupBy?.length !== 1 || body.GroupBy[0]?.Key !== 'SERVICE' ||
            body.Metrics?.join(',') !== 'UnblendedCost') throw new Error('Unexpected comparison capture range');
        const second = body.NextPageToken === 'fixture-november';
        const month = second ? '11' : '10';
        const offsetting = ['0.01','0.02','0.08','0.09','0.1','0.11','-0.03','-0.04','-0.05','-0.06','-0.07','-0.16'];
        const result = Array.from({length:second ? 30 : 31},(_,index)=>{
          const date = '2026-' + month + '-' + String(index+1).padStart(2,'0');
          const end = new ActualDate(Date.parse(date)+86_400_000).toISOString().slice(0,10);
          return {TimePeriod:{Start:date,End:end},Estimated:false,Total:{},Groups:[
            {Keys:['Amazon Elastic Compute Cloud - Compute'],Metrics:amount(second?'3':'1')},
            {Keys:['AWS Support'],Metrics:amount(second?'-0.1':'0')},
            ...offsetting.map((value,index)=>({Keys:['Fixture service '+index],Metrics:amount(second?value:'0')}))
          ]};
        });
        return awsJson({GroupDefinitions:body.GroupBy,ResultsByTime:result,
          ...(second ? {} : {NextPageToken:'fixture-november'})},'1.1');
      }
      if (mode === 'usage') {
        if (body.TimePeriod.Start !== '2026-11-01' || body.TimePeriod.End !== '2026-12-01' ||
            body.Granularity !== 'DAILY' || body.GroupBy?.length !== 1 || body.GroupBy[0]?.Key !== 'SERVICE' ||
            body.Metrics?.join(',') !== 'UnblendedCost' || body.Filter?.Dimensions?.Key !== 'RECORD_TYPE' ||
            body.Filter.Dimensions.Values.join(',') !== 'Usage') throw new Error('Usage fixture requires the approved filter');
        const second = body.NextPageToken === 'fixture-usage-tail';
        const result = Array.from({length:second ? 2 : 27},(_,index)=>{
          const dayNumber = index+(second ? 29 : 1);
          const date = '2026-11-' + String(dayNumber).padStart(2,'0');
          const end = new ActualDate(Date.parse(date)+86_400_000).toISOString().slice(0,10);
          return {TimePeriod:{Start:date,End:end},Estimated:dayNumber===30,Total:{},Groups:[
            {Keys:['Amazon Elastic Compute Cloud - Compute'],Metrics:amount(second?'7.123456789012345':'1.123456789012345')},
            {Keys:['Amazon Simple Storage Service'],Metrics:amount('0')}
          ]};
        });
        return awsJson({GroupDefinitions:body.GroupBy,ResultsByTime:result,
          ...(second ? {} : {NextPageToken:'fixture-usage-tail'})},'1.1');
      }
      if (mode === 'usage-forecast') {
        if (body.TimePeriod.Start !== '2026-11-01' || body.TimePeriod.End !== '2026-12-05' ||
            body.Granularity !== 'DAILY' || body.GroupBy?.map(group=>group.Key).join(',') !== 'SERVICE,USAGE_TYPE' ||
            body.Metrics?.join(',') !== 'UnblendedCost' || body.Filter?.Dimensions?.Key !== 'RECORD_TYPE' ||
            body.Filter.Dimensions.Values.join(',') !== 'Usage') throw new Error('Unexpected forecast fixture scope');
        const results = Array.from({length:34},(_,index)=>{
          const start = Date.parse('2026-11-01')+index*86_400_000;
          const date = offset => new ActualDate(start+offset*86_400_000).toISOString().slice(0,10);
          const charge = index<23 ? '1' : index<30 ? '2' : String(index-29);
          return {TimePeriod:{Start:date(0),End:date(1)},Estimated:index===33,Total:{},Groups:[
            {Keys:['Amazon EC2','Requests'],Metrics:amount(charge)},
            {Keys:['Amazon S3',''],Metrics:amount('0')}
          ]};
        });
        return awsJson({GroupDefinitions:body.GroupBy,ResultsByTime:results},'1.1');
      }
      if (mode === 'usage-type-group-limit' || mode === 'usage-type-byte-limit') {
        if (body.GroupBy?.map(dimension=>dimension.Key).join(',') !== 'SERVICE,USAGE_TYPE')
          throw new Error('Unexpected grouping used for size test');
        const tooMany = mode === 'usage-type-group-limit';
        const Groups = Array.from({length:tooMany ? 1201 : 200},(_,index)=>({
          Keys:['Amazon EC2','Fixture-'+index+(tooMany ? '' : 'x'.repeat(800))],Metrics:amount('1')
        }));
        return awsJson({GroupDefinitions:body.GroupBy,
          ResultsByTime:[{TimePeriod:{Start:'2026-11-01',End:'2026-11-02'},Estimated:false,Total:{},Groups}],
          ...(tooMany ? {NextPageToken:'must-not-dispatch'} : {})},'1.1');
      }
      if (mode === 'usage-types') {
        if (body.TimePeriod.Start !== '2026-11-01' || body.TimePeriod.End !== '2026-11-30' ||
            body.Granularity !== 'DAILY' || body.GroupBy?.map(group=>[group.Type,group.Key].join(':')).join(',') !==
                'DIMENSION:SERVICE,DIMENSION:USAGE_TYPE' ||
            body.Metrics?.join(',') !== 'UnblendedCost' || body.Filter?.Dimensions?.Key !== 'RECORD_TYPE' ||
            body.Filter.Dimensions.Values.join(',') !== 'Usage') throw new Error('Unexpected usage type capture scope');
        const second = body.NextPageToken === 'fixture-usage-types-tail';
        const result = Array.from({length:14},(_,index)=>{
          const dayNumber = index+(second ? 16 : 1);
          const date = '2026-11-' + String(dayNumber).padStart(2,'0');
          const end = new ActualDate(Date.parse(date)+86_400_000).toISOString().slice(0,10);
          return {TimePeriod:{Start:date,End:end},Estimated:false,Total:{},Groups:[
            {Keys:['Amazon EC2','Requests'],Metrics:amount(dayNumber===29?'6.250000000000000001':'0.250000000000000001')},
            {Keys:['Amazon EC2','Other requests'],Metrics:amount(dayNumber===29?'3.749999999999999999':'9.749999999999999999')},
            {Keys:['Amazon S3','Requests'],Metrics:amount('1')},
            {Keys:['Amazon S3',''],Metrics:amount('1')}
          ]};
        });
        return awsJson({GroupDefinitions:body.GroupBy,ResultsByTime:result,
          ...(second ? {} : {NextPageToken:'fixture-usage-types-tail'})},'1.1');
      }
      const days = body.GroupBy ? services : totals;
      return body.NextPageToken === 'fixture-page-2'
        ? awsJson({ GroupDefinitions: body.GroupBy ?? [], ResultsByTime: [days[1]] }, '1.1')
        : awsJson({ GroupDefinitions: body.GroupBy ?? [], ResultsByTime: [days[0]], NextPageToken: 'fixture-page-2' }, '1.1');
    };
  `;
}

test('AWS Data Exports uses an authorized S3 quote and the existing independent FOCUS confirmation', {timeout:60_000}, async t => {
  const {DB,id,get,post,rows,member,anotherOwnerSession,scheduledCollection} = await awsFixture(t);
  const reads = () => rows("SELECT url FROM fixture_aws_requests WHERE url LIKE 'https://s3.us-east-1.amazonaws.com/%' ORDER BY rowid");
  const fields = {connection:id,manifestUri:s3Uri,owner:accountId};
  const viewer = await member('viewer');
  const viewerPage = await get(s3Import,viewer);
  assert.equal(viewerPage.status,200);
  assert.doesNotMatch(await viewerPage.text(),/name="manifestUri"/);
  const page = await get(s3Import);
  assert.equal(page.status,200);
  assert.match(await page.text(),/name="manifestUri"/);
  assert.equal((await post(s3Import + '?/quoteS3',fields,viewer)).status,403);
  assert.equal((await post(s3Import + '?/quoteS3',fields,{origin:'https://other.example'})).status,403);
  const response = await post(s3Import + '?/quoteS3',fields);
  assert.equal(response.status,200);
  const html = await response.text();
  const quote = html.match(/<input\b[^>]*\bname="quote"\s+value="([^"]+)"/)?.[1];
  assert.ok(quote);
  assert.match(html,/0[.,]0001/);
  assert.match(html,/name="acceptCharge"\s+value="yes"/);
  assert.equal((await post(s3Import + '?/readS3',{quote})).status,400);
  assert.equal((await post(s3Import + '?/readS3',{quote,acceptCharge:'yes'},await anotherOwnerSession())).status,409);
  assert.deepEqual(await reads(),[]);

  const previewResponse = await post(s3Import + '?/readS3',{quote,acceptCharge:'yes'});
  const previewHtml = await previewResponse.text();
  assert.equal(previewResponse.status,200,previewHtml.slice(0,200));
  assert.match(previewHtml,/0[.,]12345678901234567/);
  const preview = previewHtml.match(/<input\b[^>]*\bname="preview"\s+value="([^"]+)"/)?.[1];
  assert.ok(preview);
  assert.equal((await reads()).length,4);
  assert.equal(await DB.prepare('SELECT count(*) AS n FROM aws_focus_batches').first('n'),0);
  const confirmed = await post(s3Import + '?/confirm',{preview});
  assert.equal(confirmed.status,303);
  assert.match(confirmed.headers.get('location'),/\/costs\/imports\/aws\?batch=/);
  assert.equal(await DB.prepare('SELECT count(*) AS n FROM aws_focus_batches').first('n'),1);
  assert.equal((await post(s3Import + '?/readS3',{quote,acceptCharge:'yes'})).status,409);
  await scheduledCollection(1);
  assert.equal((await reads()).length,4);
});

async function awsFixture(t) {
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-aws-cost-explorer-'));
  const bundle = join(root, 'worker');
  const configPath = join(root, 'wrangler.json');
  const setupToken = token();
  const password = token();
  let server;
  t.after(async () => {
    try {
      await server?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  await cp(dirname(built), bundle, { recursive: true, filter: path => !basename(path).startsWith('.dev.vars') });
  const fixture = join(bundle, 'aws-cost-explorer-fixture.mjs');
  await writeFile(fixture, fixtureWorker(config.main));
  config.main = fixture;
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  await writeFile(configPath, JSON.stringify(config));
  server = createTestHarness({
    root, workers: [{ configPath, secrets: { SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: token() } }]
  });
  const base = (await server.listen()).url.origin;
  const worker = server.getWorker();
  const { DB } = await worker.getEnv();
  for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
    const sql = await readFile(new URL(file, migrations), 'utf8');
    await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
  }
  await DB.batch([
    DB.prepare('CREATE TABLE fixture_aws_cost_explorer (now_ms INTEGER NOT NULL, mode TEXT NOT NULL)'),
    DB.prepare("INSERT INTO fixture_aws_cost_explorer VALUES (?, 'normal')").bind(Date.parse(observedAt)),
    DB.prepare('CREATE TABLE fixture_aws_requests (url TEXT NOT NULL, target TEXT, body TEXT NOT NULL)')
  ]);
  const request = (path, init) => server.fetch(new URL(path, base).href, { redirect: 'manual', ...init });
  const setup = await request('/setup', {
    method: 'POST', headers: { origin: base, accept: 'text/html' },
    body: new URLSearchParams({ setupToken, password, locale: 'ja', timeZone: 'UTC', displayCurrency: 'USD' })
  });
  assert.equal(setup.status, 303);
  const cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
  assert.match(cookie, /finopsdeck_session=/);
  const post = (path, fields, headers) => request(path, {
    method: 'POST', headers: { origin: base, cookie, accept: 'text/html', ...headers }, body: new URLSearchParams(fields)
  });
  const get = (path, headers) => request(path, { headers: { cookie, accept: 'text/html', ...headers } });
  const mcp = (name, args, headers) => request('/mcp',{
    method:'POST',
    headers:{origin:base,cookie,'content-type':'application/json',accept:'application/json, text/event-stream',...headers},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})
  });
  const rows = async (sql, ...args) => (await DB.prepare(sql).bind(...args).all()).results;
  const paid = async () => (await rows("SELECT body FROM fixture_aws_requests WHERE url='https://ce.us-east-1.amazonaws.com/' ORDER BY rowid"))
    .map(({ body }) => JSON.parse(body));

  const connection = await post('/connections/new/aws?/connect', {
    label: 'AWS billing fixture', accessKeyId, secretAccessKey, sessionToken
  });
  assert.equal(connection.status, 200, await connection.text());
  async function collected(at) {
    const connected = DB.prepare(`SELECT id FROM connections WHERE provider_id='aws'
      AND status='connected' AND lease_token IS NULL AND last_collected_at=?`).bind(at);
    for (let attempt = 0; attempt < 100; attempt++) {
      const id = await connected.first('id');
      if (id) return id;
      await delay(100);
    }
    assert.fail('AWS Free Tier collection did not finish at ' + at);
  }
  const id = await collected(observedAt);
  assert.deepEqual(await rows(`SELECT target FROM fixture_aws_requests ORDER BY target`), [
    { target: 'AWSFreeTierService.GetAccountPlanState' }, { target: 'AWSFreeTierService.GetFreeTierUsage' }
  ]);
  const path = '/connections/' + id + '/aws-cost-explorer';
  const prepare = async (input = form, headers) => {
    const response = await post(path + '?/prepare', input, headers);
    const html = await response.text();
    assert.equal(response.status, 200);
    const quote = html.match(/<input\b[^>]*\bname="quoteId"\s+value="([^"]+)"/)?.[1];
    assert.ok(quote, 'the preparation response contains a confirmation ID');
    const consent = html.match(/<input\b[^>]*\bname="acceptCharge"[^>]*>/)?.[0];
    assert.ok(consent, 'the preparation response asks for charge consent');
    assert.match(consent, /\svalue="yes"(?=[\s/>])/);
    assert.match(consent, /\srequired(?=[\s=/>])/);
    return quote;
  };
  const confirm = (quoteId, headers) => post(path + '?/confirm', { quoteId, acceptCharge: 'yes' }, headers);
  const configure = (minutes, mode = 'normal') => DB.prepare('UPDATE fixture_aws_cost_explorer SET now_ms=?,mode=?')
    .bind(Date.parse(observedAt) + minutes * 60_000, mode).run();
  const saved = () => DB.prepare('SELECT report FROM aws_cost_explorer_reports WHERE connection_id=?').bind(id).first('report');
  const report = async () => JSON.parse(await saved());
  const member = async role => {
    const key = token();
    const memberId = crypto.randomUUID();
    await DB.batch([
      DB.prepare(`INSERT INTO workspace_members (id,role,status,locale,time_zone,display_currency,created_at)
        VALUES (?,?,'active','ja','UTC','USD',?)`).bind(memberId, role, observedAt),
      DB.prepare('INSERT INTO workspace_member_sessions VALUES (?,?,?)')
        .bind(await digestToken(key), memberId, Date.parse(observedAt) + 86_400_000)
    ]);
    return { cookie: 'finopsdeck_session=' + key };
  };
  const anotherOwnerSession = async () => {
    const response = await post('/login', { password }, { cookie: '' });
    assert.equal(response.status, 303);
    const other = response.headers.getSetCookie().find(line => line.startsWith('finopsdeck_session='));
    assert.ok(other);
    return { cookie: other.split(';', 1)[0] };
  };
  const scheduledCollection = async minutes => {
    await configure(minutes);
    const at = new Date(Date.parse(observedAt) + minutes * 60_000);
    await DB.prepare('UPDATE connections SET due_at=? WHERE id=?').bind(at.getTime(), id).run();
    assert.equal((await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: at })).outcome, 'ok');
    await collected(at.toISOString());
  };
  return {
    DB, id, path, post, get, mcp, rows, paid, prepare, confirm, configure, saved, report, member, anotherOwnerSession,
    scheduledCollection
  };
}

test('AWS Cost Explorer requires a one-time charge confirmation before sending paid requests', { timeout: 60_000 }, async t => {
  const { DB, id, path, get, post, rows, paid, prepare, confirm, configure, report, member, anotherOwnerSession } =
    await awsFixture(t);
  const connectionPage = await get('/connections/' + id + '?view=billing');
  assert.equal(connectionPage.status, 200);
  assert.ok((await connectionPage.text()).includes('href="' + path + '"'));
  const page = await get(path);
  assert.equal(page.status, 200);
  assert.equal((await get(path, { cookie: '' })).status, 303);
  const viewer = await member('viewer');
  assert.equal((await get(path, viewer)).status, 403);
  assert.equal((await post(path + '?/prepare', form, viewer)).status, 403);
  for (const extra of [
    { from: '2026-11-31' },
    { to: '2026-11-30' },
    { to: '2026-12-04' },
    { from: '2026-10-01' },
    { grouping: 'usage_type' }
  ]) {
    assert.equal((await post(path + '?/prepare', { ...form, ...extra })).status, 400);
  }
  assert.equal((await post(path + '?/prepare', form, { origin: 'https://other.example' })).status, 403);
  await prepare({...form,from:'2026-10-02'});
  assert.deepEqual(await paid(),[],'a 62-day quote does not dispatch a priced request before confirmation');

  const oldBudget = await prepare();
  await DB.prepare('UPDATE aws_cost_explorer_reports SET quote_budget=? WHERE connection_id=?')
    .bind('primary:USD:0.01:2',id).run();
  assert.equal((await confirm(oldBudget)).status,409);
  assert.deepEqual(await paid(),[]);

  const expires = await prepare();
  assert.equal((await post(path + '?/confirm', { quoteId: expires })).status, 400);
  assert.equal((await post(path + '?/confirm', { quoteId: expires, acceptCharge: 'true' })).status, 400);
  assert.equal((await confirm(expires, viewer)).status, 403);
  assert.equal((await confirm(expires, { origin: 'https://other.example' })).status, 403);
  await configure(11);
  assert.equal((await confirm(expires)).status, 409);
  const quote = await prepare();
  assert.equal((await confirm(quote, await anotherOwnerSession())).status, 409);
  assert.deepEqual(await paid(), []);
  assert.equal((await rows('SELECT url FROM fixture_aws_requests')).length, 2);

  const confirmations = await Promise.all([confirm(quote), confirm(quote)]);
  assert.deepEqual(confirmations.map(response => response.status).sort(), [303, 409]);
  const redirect = confirmations.find(response => response.status === 303);
  assert.equal(redirect.headers.get('location'), path);
  assert.equal((await confirm(quote)).status, 409);
  assert.deepEqual(await paid(), [
    { TimePeriod: { Start: '2026-12-01', End: '2026-12-03' }, Granularity: 'DAILY', Metrics: ['UnblendedCost'] },
    { TimePeriod: { Start: '2026-12-01', End: '2026-12-03' }, Granularity: 'DAILY', Metrics: ['UnblendedCost'],
      NextPageToken: 'fixture-page-2' }
  ]);
  const result = await report();
  assert.equal(result.requestCount, 2);
  assert.deepEqual(result.days, [
    { date: '2026-12-01', estimated: false, amounts: [{ service: null, currency: 'USD', amount: '0' }] },
    { date: '2026-12-02', estimated: true, amounts: [{ service: null, currency: 'USD', amount: '-0.000000000000001' }] }
  ]);
  const savedPage = await get(redirect.headers.get('location'));
  assert.equal(savedPage.status, 200);
  const html = await savedPage.text();
  assert.match(html, /<html\b[^>]*lang="ja"/);
  assert.match(html, /<h2 id="aws-cost-explorer-result">[^<]*[ぁ-んァ-ン一-龯]/);
  assert.match(html, /-USD\s+0\.000000000000001/);
  assert.ok(!html.includes(secretAccessKey) && !html.includes(sessionToken));
  assert.match(html,/data-aws-cost-explorer-comparison-period="day"/);
  const week = await get(path+'?comparison=week');
  assert.equal(week.status,200);
  assert.match(await week.text(),/data-aws-cost-explorer-comparison-period="week"/);
  assert.equal((await get(path+'?comparison=week',viewer)).status,403);
  assert.equal((await paid()).length, 2);
});

test('AWS Cost Explorer compares two complete saved months without any new provider request', {timeout:60_000}, async t => {
  const {DB,id,path,get,configure,prepare,confirm,report,paid}=await awsFixture(t);
  const withoutReport=await get(path+'?comparison=month');
  assert.equal(withoutReport.status,200);
  assert.doesNotMatch(await withoutReport.text(),/data-aws-cost-explorer-comparison-period/);
  await configure(1,'comparison');
  const quote=await prepare({from:'2026-10-01',to:'2026-11-30',grouping:'service'});
  assert.deepEqual(await paid(),[]);
  assert.equal((await confirm(quote)).status,303);
  assert.equal((await report()).days.length,61);
  const upstream=await paid();
  assert.equal(upstream.length,2);
  assert.deepEqual(upstream.map(row=>row.NextPageToken),[undefined,'fixture-november']);
  const byMonth=await get(path+'?comparison=month');
  assert.equal(byMonth.status,200);
  const html=await byMonth.text();
  const first=html.indexOf('data-aws-cost-explorer-comparison-period="month"');
  const after=html.indexOf('</section>',first);
  assert.ok(first>0 && after>first);
  const comparison=html.slice(first,after);
  assert.match(comparison,/data-aws-cost-explorer-comparison-currency="USD"/);
  for (const value of ['31','87','56']) assert.match(comparison,new RegExp('USD\\s+'+value+'(?:[.][0-9]+)?'));
  assert.match(comparison,/Amazon Elastic Compute Cloud - Compute/);
  assert.match(comparison,/AWS Support/);
  const other=comparison.match(/<tr\b[^>]*data-aws-cost-explorer-comparison-other[^>]*>[\s\S]*?<\/tr>/)?.[0];
  assert.ok(other,'the comparison reports the sum of omitted service rows');
  assert.match(other,/USD\s+0\.90?/);
  assert.deepEqual(await paid(),upstream);
  await DB.prepare('UPDATE credentials SET encrypted=? WHERE connection_id=?').bind('replacement-fixture-ciphertext',id).run();
  const rotated=await get(path+'?comparison=month');
  assert.equal(rotated.status,200);
  assert.doesNotMatch(await rotated.text(),/data-aws-cost-explorer-comparison-period/);
  assert.deepEqual(await paid(),upstream);
});

test('AWS Cost Explorer preserves the saved service report when throttled or when pagination exceeds its request cap',
  { timeout: 60_000 }, async t => {
    const { DB, id, path, post, get, rows, paid, prepare, confirm, configure, saved, report, member, scheduledCollection } =
      await awsFixture(t);
    await DB.batch([
      DB.prepare(`INSERT INTO aws_focus_batches
        (id,export_arn,billing_month,execution_id,data_version,created_at,row_count,source_hash,source_manifest,source_parts,report)
        VALUES ('focus-fixture','arn:aws:bcm-data-exports:us-east-1:123456789012:export/focus-fixture',
          '2026-12','fixture-execution','1.2',?,1,'fixture-hash','{}','[]','{"totals":[]}')`).bind(observedAt),
      DB.prepare(`INSERT INTO cost_records
        (connection_id,source_record_key,mapping_version,focus_input_version,source_type,source_ref,billing_currency,
          billed_cost,metric_id,grain,scope,completeness,observed_at)
        VALUES (?,'native-focus-fixture','fixture/1','1.2','native_focus','fixture','USD','2.50',
          'fixture.billed_cost','daily','account','complete',?)`).bind(id, observedAt)
    ]);
    const nativeEvidence = async () => Promise.all([
      rows('SELECT * FROM aws_focus_batches ORDER BY id'),
      rows('SELECT * FROM cost_records ORDER BY connection_id,source_record_key'),
      rows("SELECT value FROM metric_current WHERE connection_id=? AND metric_id='aws.free_plan_credits'", id)
    ]);
    const before = await nativeEvidence();
    assert.equal(before[0].length, 1);
    assert.equal(before[1].length, 1);
    assert.deepEqual(before[2], [{ value: '25' }]);
    const admin = await member('admin');
    const serviceForm = { ...form, grouping: 'service' };
    const quote = await prepare(serviceForm, admin);
    assert.deepEqual(await paid(), []);
    const accepted = await confirm(quote, admin);
    assert.equal(accepted.status, 303);
    assert.deepEqual((await report()).days.map(day => day.amounts), [
      [{ service: 'Amazon Elastic Compute Cloud - Compute', currency: 'USD', amount: '0' }],
      [{ service: 'AWS Support', currency: 'USD', amount: '-0.000000000000001' }]
    ]);
    const snapshot = await saved();
    assert.deepEqual((await paid()).map(body => body.GroupBy), [
      [{ Type: 'DIMENSION', Key: 'SERVICE' }], [{ Type: 'DIMENSION', Key: 'SERVICE' }]
    ]);

    await configure(1, 'throttled');
    const throttled = await confirm(await prepare());
    assert.equal(throttled.status, 429);
    assert.ok(!(await throttled.text()).includes('synthetic upstream detail'));
    assert.equal((await paid()).length, 3);
    assert.equal(await saved(), snapshot);
    assert.equal((await post(path + '?/prepare', form)).status, 429);
    assert.equal((await paid()).length, 3);

    await configure(4, 'unended');
    const overCapQuote = await prepare();
    const overCap = await confirm(overCapQuote);
    assert.ok(overCap.status >= 400 && overCap.status < 600, 'an unfinished paginated report fails');
    assert.equal((await confirm(overCapQuote)).status, 409);
    assert.deepEqual((await paid()).slice(3).map(body => body.NextPageToken), [undefined, '1', '2']);
    assert.equal(await saved(), snapshot);
    const previous = await get(path);
    assert.equal(previous.status, 200);
    assert.match(await previous.text(), /Amazon Elastic Compute Cloud - Compute/);
    await scheduledCollection(5);
    assert.equal((await paid()).length, 6);
    assert.equal((await rows("SELECT target FROM fixture_aws_requests WHERE url='https://freetier.us-east-1.api.aws/'")).length, 4);
    assert.equal(await saved(), snapshot);
    assert.deepEqual(await nativeEvidence(), before);
  }
);


test('AWS saved Usage anomalies preserve paid permission, charge scope, coverage, and native amounts', {timeout:60_000}, async t => {
  const {DB,id,path,post,get,mcp,configure,prepare,confirm,report,paid,member} = await awsFixture(t);
  const api = '/api/v1/aws-cost-explorer-anomalies?connectionId=' + id;
  const selected = api + '&date=2026-11-29';
  const tool = 'get_aws_cost_explorer_anomalies';
  const args = {connectionId:id,date:'2026-11-29'};
  const getJson = (url, headers) => get(url,{accept:'application/json',...headers});
  const viewer = await member('viewer');
  const admin = await member('admin');
  const secret = token();
  await DB.prepare("INSERT INTO access_tokens (id,token_hash,label,scope,created_at,expires_at) VALUES (?,?,?,'read',?,?)")
    .bind(crypto.randomUUID(),await digestToken(secret),'fixture',observedAt,Date.parse(observedAt)+86_400_000).run();
  const bearer = {cookie:'',authorization:'Bearer '+secret};
  assert.equal((await getJson(api,{cookie:''})).status,401);
  for (const forbidden of [viewer,bearer]) {
    assert.equal((await getJson(api,forbidden)).status,403);
    assert.equal((await (await mcp(tool,args,forbidden)).json()).result.isError,true);
  }
  assert.equal((await (await getJson(api)).json()).data,null);
  const previous = await prepare({...form,grouping:'service'},admin);
  assert.equal((await confirm(previous,admin)).status,303);
  assert.equal((await (await getJson(api)).json()).data,null);
  const oldRequests = await paid();

  const fields = {from:'2026-11-01',to:'2026-11-30',grouping:'usage-service'};
  await configure(1,'usage');
  const quote = await prepare(fields,admin);
  assert.equal((await report()).grouping,'service','quote preparation preserves the previous report');
  const row = await DB.prepare('SELECT quote_budget,usage_only,grouping FROM aws_cost_explorer_reports WHERE connection_id=?')
    .bind(id).first();
  assert.equal(row?.usage_only,1);
  assert.equal(row?.grouping,'service');
  assert.notEqual(row?.quote_budget,'primary:USD:0.01:3','the older worker cannot claim the new quote');
  await DB.prepare("UPDATE aws_cost_explorer_reports SET quote_budget='primary:USD:0.01:3' WHERE connection_id=?").bind(id).run();
  assert.equal((await confirm(quote,admin)).status,409,'a legacy budget cannot authorize the filtered request');
  assert.deepEqual(await paid(),oldRequests);
  await DB.prepare("UPDATE aws_cost_explorer_reports SET quote_id=?,grouping='total' WHERE connection_id=?")
    .bind(token(),id).run();
  assert.equal(await DB.prepare('SELECT usage_only FROM aws_cost_explorer_reports WHERE connection_id=?')
    .bind(id).first('usage_only'),0,'a legacy replacement quote restores ordinary scope after rollback');
  const approved = await prepare(fields,admin);
  const confirmation = await post(path + '?/confirm&comparison=week&anomalyDate=2026-11-29',
    {quoteId:approved,acceptCharge:'yes',grouping:'total'},admin);
  assert.equal(confirmation.status,303);
  assert.equal(confirmation.headers.get('location'),path+'?comparison=week&anomalyDate=2026-11-29');
  assert.equal((await confirm(approved,admin)).status,409);
  assert.equal((await report()).grouping,'usage-service');
  const encrypted = await DB.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').bind(id).first('encrypted');
  const fingerprint = await digestToken(encrypted);
  const savedDigest = await DB.prepare('SELECT report_credential_fingerprint FROM aws_cost_explorer_reports WHERE connection_id=?')
    .bind(id).first('report_credential_fingerprint');
  assert.notEqual(savedDigest,fingerprint,'a rolled-back worker cannot display a filtered report as ordinary spend');
  assert.ok(savedDigest.endsWith(fingerprint),'the scoped report still binds to the same credential');
  const calls = await paid();
  assert.equal(calls.length,4);
  assert.deepEqual(calls.slice(2).map(call=>call.Filter),Array(2).fill({Dimensions:{Key:'RECORD_TYPE',Values:['Usage']}}));

  const response = await getJson(selected,admin);
  assert.equal(response.status,200);
  assert.match(response.headers.get('cache-control'),/no-store/);
  const payload = (await response.json()).data;
  const [series] = payload.series;
  assert.equal(payload.date,'2026-11-29');
  assert.equal(payload.candidateState,'ready');
  assert.equal(series.account.kind,'spike');
  assert.equal(series.account.observed,'7.123456789012345');
  assert.equal(series.account.expected,'1.123456789012345');
  assert.equal(series.account.delta,'6');
  assert.equal(series.account.baseline.usableDays,27);
  assert.equal(series.services.present,2);
  assert.equal(series.services.comparable,2);
  assert.deepEqual(series.services.findings.map(finding=>finding.service),['Amazon Elastic Compute Cloud - Compute']);
  const last = (await (await getJson(api)).json()).data;
  assert.equal(last.candidateState,'estimated');
  assert.equal(last.series[0].account.observed,null);
  for (const invalid of [api+'&date=2026-11-31',selected+'&date=2026-11-28',selected+'&unexpected=1']) {
    assert.equal((await getJson(invalid)).status,400);
  }
  assert.equal((await (await getJson(api+'&date=2026-10-31')).json()).data,null);
  const toolReply = (await (await mcp(tool,args,admin)).json()).result;
  assert.deepEqual(toolReply.structuredContent?.data,payload);
  const page = await get(path+'?anomalyDate=2026-11-29&comparison=week',admin);
  assert.equal(page.status,200);
  const html = await page.text();
  assert.match(html,/data-aws-cost-explorer-anomaly-date="2026-11-29"/);
  assert.match(html,/data-aws-cost-explorer-comparison-period="week"/);
  assert.ok(!html.includes(secretAccessKey) && !html.includes(sessionToken));

  await DB.prepare("UPDATE connections SET status='paused' WHERE id=?").bind(id).run();
  assert.equal((await (await getJson(api)).json()).data,null);
  await DB.prepare("UPDATE connections SET status='connected' WHERE id=?").bind(id).run();
  await DB.prepare('UPDATE credentials SET encrypted=? WHERE connection_id=?').bind('rotated-fixture',id).run();
  assert.equal((await (await getJson(api)).json()).data,null);
  assert.deepEqual(await paid(),calls,'review and read APIs do not dispatch any request');
});


test('AWS approved usage-type detail reconciles two dimensions and finds a hidden within-service increase', {timeout:60_000}, async t=>{
  const {DB,id,path,post,get,mcp,configure,prepare,confirm,report,paid,member,saved,scheduledCollection}=await awsFixture(t);
  const admin=await member('admin');
  const viewer=await member('viewer');
  const start={...form,grouping:'service'};
  const previous=await prepare(start,admin);
  assert.equal((await confirm(previous,admin)).status,303);
  const callsBefore=await paid();
  const existing=await saved();

  await configure(1,'usage-types');
  const fields={from:'2026-11-01',to:'2026-11-29',grouping:'usage-service-type'};
  assert.equal((await post(path+'?/prepare',fields,viewer)).status,403);
  const first=await prepare(fields,admin);
  const quoteRow=await DB.prepare('SELECT quote_budget AS budget,grouping,usage_only AS usageOnly FROM aws_cost_explorer_reports WHERE connection_id=?')
    .bind(id).first();
  assert.deepEqual([quoteRow.grouping,quoteRow.usageOnly],['service',1]);
  assert.notEqual(quoteRow.budget,'usage-service-v1:primary:USD:0.01:3','a previous Worker cannot confirm the new scope');
  await DB.prepare("UPDATE aws_cost_explorer_reports SET quote_budget='primary:USD:0.01:3' WHERE connection_id=?").bind(id).run();
  assert.equal((await confirm(first,admin)).status,409);
  assert.deepEqual(await paid(),callsBefore);
  assert.equal(await saved(),existing);

  const sealed=await prepare(fields,admin);
  const result=await post(path+'?/confirm&comparison=day&anomalyDate=2026-11-29',
    {quoteId:sealed,acceptCharge:'yes',grouping:'total'},admin);
  assert.equal(result.status,303);
  assert.equal((await confirm(sealed,admin)).status,409);
  const stored=await report();
  assert.equal(stored.grouping,'usage-service-type');
  assert.equal(stored.days.at(-1).amounts.find(row=>row.service==='Amazon S3' && row.usageType==='').amount,'1');
  assert.deepEqual(stored.days.find(day=>day.date==='2026-11-15').amounts,[]);
  const calls=await paid();
  assert.deepEqual(calls.slice(callsBefore.length).map(call=>[
    call.TimePeriod,call.Granularity,call.GroupBy,call.Filter,call.NextPageToken
  ]),[undefined,'fixture-usage-types-tail'].map(token=>[
    {Start:'2026-11-01',End:'2026-11-30'},'DAILY',
    [{Type:'DIMENSION',Key:'SERVICE'},{Type:'DIMENSION',Key:'USAGE_TYPE'}],
    {Dimensions:{Key:'RECORD_TYPE',Values:['Usage']}},token
  ]));

  const args={connectionId:id,date:'2026-11-29'};
  const response=await get('/api/v1/aws-cost-explorer-anomalies?'+new URLSearchParams(args),{accept:'application/json',...admin});
  assert.equal(response.status,200);
  const {data}=await response.json();
  const [series]=data.series;
  assert.deepEqual([series.account.kind,series.account.observed,series.account.expected,series.services.anomalous],['normal','12','12',0]);
  assert.deepEqual([series.usageTypes.present,series.usageTypes.comparable,series.usageTypes.anomalous,series.usageTypes.unattributed],[3,3,1,1]);
  const [finding]=series.usageTypes.findings;
  assert.deepEqual([finding.service,finding.usageType,finding.assessment.kind,finding.assessment.delta,finding.assessment.baseline.usableDays],
    ['Amazon EC2','Requests','spike','6',27]);
  assert.deepEqual((await (await mcp('get_aws_cost_explorer_anomalies',args,admin)).json()).result.structuredContent.data,data);
  const html=await (await get(path+'?comparison=day&anomalyDate=2026-11-29',admin)).text();
  assert.match(html,/data-aws-cost-explorer-anomaly-usage-type="Requests"/);
  assert.match(html,/data-aws-cost-explorer-comparison-usage-type="Requests"/);
  assert.ok(!html.includes(secretAccessKey) && !html.includes(sessionToken));

  const credential=await DB.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').bind(id).first('encrypted');
  const digest=await digestToken(credential);
  const fingerprint=await DB.prepare('SELECT report_credential_fingerprint FROM aws_cost_explorer_reports WHERE connection_id=?')
    .bind(id).first('report_credential_fingerprint');
  assert.equal(fingerprint,'usage-service-type-v1:'+digest);
  const storeFingerprint=DB.prepare('UPDATE aws_cost_explorer_reports SET report_credential_fingerprint=? WHERE connection_id=?');
  for (const oldFingerprint of [digest,'usage-service-v1:'+digest]) {
    await storeFingerprint.bind(oldFingerprint,id).run();
    const read=await get('/api/v1/aws-cost-explorer-anomalies?'+new URLSearchParams(args),admin);
    assert.equal((await read.json()).data,null,'a legacy scope marker cannot publish the typed capture');
  }
  await storeFingerprint.bind(fingerprint,id).run();
  await scheduledCollection(4);
  assert.deepEqual(await paid(),calls,'reading, comparisons, and routine collection make no Cost Explorer calls');

  const lastGood=await saved();
  for (const [offset,mode] of ['usage-type-group-limit','usage-type-byte-limit'].entries()) {
    await configure(5+offset,mode);
    const attempts=(await paid()).length;
    const oversize=await prepare(fields,admin);
    assert.equal((await confirm(oversize,admin)).status,422,mode);
    assert.equal(await saved(),lastGood);
    assert.equal((await paid()).length,attempts+1,'no further request after the typed capture fails');
  }
});


test('AWS Usage monthly forecast shares the saved projection across the connection, REST and MCP', {timeout:60_000}, async t=>{
  const {DB,id,path,get,mcp,configure,prepare,confirm,paid,member,rows}=await awsFixture(t);
  const endpoint='/api/v1/aws-cost-explorer-usage-forecast?connectionId='+id;
  const tool='get_aws_cost_explorer_usage_forecast';
  const args={connectionId:id};
  const json=(url,headers)=>get(url,{accept:'application/json',...headers});
  const viewer=await member('viewer');
  const admin=await member('admin');
  const readToken=token();
  await DB.prepare("INSERT INTO access_tokens (id,token_hash,label,scope,created_at,expires_at) VALUES (?,?,?,'read',?,?)")
    .bind(crypto.randomUUID(),await digestToken(readToken),'fixture',observedAt,Date.parse(observedAt)+86_400_000).run();
  assert.equal((await json(endpoint,{cookie:''})).status,401);
  for (const denied of [viewer,{cookie:'',authorization:'Bearer '+readToken}]) {
    assert.equal((await json(endpoint,denied)).status,403);
    const result=await (await mcp(tool,args,denied)).json();
    assert.equal(result.result?.isError,true,JSON.stringify(result));
  }
  const unsupported=await prepare();
  assert.equal((await confirm(unsupported)).status,303);
  assert.equal((await (await json(endpoint)).json()).data,null);
  const evidence=()=>rows('SELECT id,source_hash FROM aws_focus_batches ORDER BY id');
  const focusBefore=await evidence();

  await configure(1200,'usage-forecast');
  const quote=await prepare({from:'2026-11-01',to:'2026-12-04',grouping:'usage-service-type'},admin);
  assert.equal((await confirm(quote,admin)).status,303);
  const captures=await paid();
  assert.equal(captures.length,3);
  assert.deepEqual(captures.at(-1).Filter,{Dimensions:{Key:'RECORD_TYPE',Values:['Usage']}});

  const response=await json(endpoint,admin);
  assert.equal(response.status,200);
  assert.match(response.headers.get('cache-control'),/no-store/);
  const {data,meta}=await response.json();
  assert.equal(data.source,'aws-cost-explorer-primary-usage');
  assert.equal(data.method,'utc-daily-mean');
  assert.equal(data.periodStart,'2026-12-01');
  assert.equal(data.periodEnd,'2027-01-01');
  assert.deepEqual(data.rows,[{currency:'USD',status:'ready',projection:{
    observedDays:3,observedThrough:'2026-12-03',observedAmount:'6',
    monthEndAmount:'62',lowerAmount:'34',upperAmount:'90'
  },backtest:{
    periodStart:'2026-11-01',periodEnd:'2026-12-01',forecastDate:'2026-11-24',
    forecastAmount:'30',actualAmount:'37',absoluteError:'7'
  }}]);
  const reply=await mcp(tool,args,admin);
  assert.equal(reply.status,200);
  assert.deepEqual((await reply.json()).result.structuredContent,{data,asOf:meta.asOf});
  for (const invalid of [endpoint+'&connectionId='+id,endpoint+'&date=2026-12-04',endpoint.replace(id,'bad')]) {
    assert.equal((await json(invalid,admin)).status,400);
  }
  const page=await get(path,admin);
  assert.equal(page.status,200);
  const html=await page.text();
  assert.match(html,/id="aws-cost-explorer-usage-forecast"/);
  assert.match(html,/USD\s*62(?:[.,]00)?/);
  await DB.prepare("UPDATE connections SET status='paused' WHERE id=?").bind(id).run();
  assert.equal((await (await json(endpoint,admin)).json()).data,null);
  await DB.prepare("UPDATE connections SET status='connected' WHERE id=?").bind(id).run();
  await DB.prepare('UPDATE credentials SET encrypted=? WHERE connection_id=?').bind('rotated-fixture',id).run();
  assert.equal((await (await json(endpoint,admin)).json()).data,null);
  assert.deepEqual(await paid(),captures,'opening any forecast surface never contacts AWS');
  assert.deepEqual(await evidence(),focusBefore);
});
