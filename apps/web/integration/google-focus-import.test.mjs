import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {cp,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createTestHarness,unstable_splitSqlQuery} from 'wrangler';
import {digestToken} from '../../../packages/core/src/security.ts';

const workspace = fileURLToPath(new URL('..',import.meta.url));
const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
const focus = '/costs/imports/google-cloud/focus';
const standard = '/costs/imports/google-cloud';
const account = '123456-ABCDEF-123456';
const instant = '2026-11-03T12:00:00.000001Z';
const nextInstant = '2026-11-04T12:00:00.000001Z';
const filename = 'google-billing.ndjson';
const token = () => randomBytes(32).toString('base64url');
const line = {
  BillingAccountId:account,BillingAccountType:null,BillingCurrency:'USD',BillingPeriodStart:'2026-10-01T00:00:00Z',
  BillingPeriodEnd:'2026-11-01T00:00:00Z',ChargePeriodStart:'2026-09-30T22:00:00.000001Z',
  ChargePeriodEnd:'2026-09-30T23:00:00.000001Z',ChargeCategory:'Usage',ChargeClass:null,ChargeDescription:'Synthetic compute',
  BilledCost:'9007199254740993.000000001',EffectiveCost:'1.25',ContractedCost:'3',ListCost:'4',x_ExportTime:'2026-11-02T00:00:00Z',
  ServiceName:'Synthetic compute',SkuId:'test-sku',SubAccountId:'test-project',ResourceId:'=label',x_Credits:[]
};
const correction = {...line,ChargeCategory:'Adjustment',ChargeClass:'Correction',ChargePeriodStart:null,
  BilledCost:-9007199254740992,EffectiveCost:null,ContractedCost:'-3',ListCost:'-2'};
const free = {...line,BillingCurrency:'JPY',BilledCost:0,EffectiveCost:0,ContractedCost:0,ListCost:0};
const content = rows => '\uFEFF' + rows.map(row => JSON.stringify(row)).join('\r\n') + '\r\n';
const original = content([line,correction,free]);

function upload(data,at,count,invoiceMonth='2026-10') {
  const form = new FormData();
  for (const [name,value] of Object.entries({accountId:account,invoiceMonth,expectedRows:String(count),capturedAt:at,complete:'on'})) {
    form.append(name,value);
  }
  form.append('files',new File([data],filename,{type:'application/x-ndjson'}));
  return form;
}

test('Google Cloud billing archives separate FOCUS and Standard and expose Standard drivers on demand', {timeout:90_000},async () => {
  const built = join(workspace,'.svelte-kit/cloudflare/worker/wrangler.json');
  const config = JSON.parse(await readFile(built,'utf8'));
  const root = await mkdtemp(join(tmpdir(),'finopsdeck-gcp-focus-'));
  const bundle = join(root,'worker');
  const configPath = join(root,'wrangler.json');
  await cp(dirname(built),bundle,{recursive:true,filter:path=>!basename(path).startsWith('.dev.vars')});
  config.main = join(bundle,basename(config.main));
  config.assets.directory = resolve(dirname(built),config.assets.directory);
  const setupToken = token();
  await writeFile(configPath,JSON.stringify(config));
  const server = createTestHarness({root,workers:[{configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:token()}}]});
  try {
    const base = (await server.listen()).url.origin;
    const {DB} = await server.getWorker().getEnv();
    for (const file of (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file,migrations),'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement=>DB.prepare(statement)));
    }
    const setup = await server.fetch(base+'/setup',{method:'POST',redirect:'manual',headers:{origin:base,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'en',timeZone:'UTC',displayCurrency:'USD'})});
    assert.equal(setup.status,303);
    const cookie = setup.headers.getSetCookie().map(line=>line.split(';',1)[0]).join('; ');
    const request = (path,headers={cookie,accept:'text/html'}) => server.fetch(base+path,{redirect:'manual',headers});
    const post = async (path,body,origin=base) => {
      const headers = {origin,cookie,accept:'text/html'};
      if (body instanceof FormData) {
        const encoded = new Response(body);
        headers['content-type'] = encoded.headers.get('content-type');
        body = await encoded.arrayBuffer();
      }
      return server.fetch(base+path,{method:'POST',redirect:'manual',headers,body});
    };
    const preview = async (text,at,count,invoiceMonth='2026-10') => {
      const response = await post(focus+'?/preview',upload(text,at,count,invoiceMonth));
      assert.equal(response.status,200);
      const html = await response.text();
      assert.match(html,/data-gcp-focus-preview/);
      const confirmation = html.match(/name="preview"\s+value="([^"]+)"/)?.[1];
      assert.ok(confirmation,'the preview contains a confirmation token');
      return confirmation;
    };
    const readConfirmation = response => {
      assert.equal(response.status,303);
      const destination = new URL(response.headers.get('location'),base);
      assert.equal(destination.pathname,focus);
      const id = destination.searchParams.get('batch');
      assert.match(id,/^[a-f0-9-]{36}$/);
      return id;
    };
    const submit = confirmation => post(focus+'?/confirm',new URLSearchParams({preview:confirmation}));
    const confirm = async confirmation => readConfirmation(await submit(confirmation));
    const download = id => focus+'/'+id+'/export?'+new URLSearchParams({part:filename});

    assert.equal((await request(focus,{})).status,303);
    assert.equal((await request(focus)).status,200);
    assert.equal((await request(standard)).status,200);
    assert.equal((await post(focus+'?/preview',upload(original,instant,3),'https://other.example')).status,403);
    assert.equal((await post(focus+'?/preview',upload(original,instant,4))).status,422);
    const firstPreview = await preview(original,instant,3);
    assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM gcp_focus_batches').first('n'),0);
    assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM gcp_focus_scopes').first('n'),0);
    assert.equal((await post(standard+'?/confirm',new URLSearchParams({preview:firstPreview}))).status,409);
    const first = await confirm(firstPreview);
    assert.equal(await confirm(firstPreview),first);
    const detail = await request(focus+'?batch='+first);
    assert.equal(detail.status,200);
    const html = await detail.text();
    assert.match(html,/id="gcp-focus-batch"/);
    assert.match(html,/data-gcp-focus-currency="USD"/);
    assert.match(html,/1\.000000001/);
    assert.match(html,/Period end/);
    const {report} = await DB.prepare('SELECT report FROM gcp_focus_batches WHERE id=?').bind(first).first();
    assert.deepEqual(JSON.parse(report).totals,[
      {currency:'JPY',billed:'0',effective:'0',contracted:'0',list:'0'},
      {currency:'USD',billed:'1.000000001',effective:null,contracted:'0',list:'2'}
    ]);
    assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM gcp_billing_batches').first('n'),0);
    const source = await request(download(first));
    assert.equal(source.status,200);
    assert.equal(source.headers.get('content-type'),'application/x-ndjson; charset=utf-8');
    assert.equal(source.headers.get('cache-control'),'private, no-store');
    assert.deepEqual(Buffer.from(await source.arrayBuffer()),Buffer.from(original));
    assert.equal((await request(download(first),{})).status,303);
    assert.equal((await request(standard+'/'+first+'/export?part='+filename)).status,404);
    assert.equal((await post(focus+'?/preview',upload(content([free,correction,line]),instant,3))).status,409);

    const candidates = await Promise.all([
      preview(content([{...line,BilledCost:'0'}]),nextInstant,1),
      preview(content([{...line,BilledCost:'1'}]),nextInstant,1)
    ]);
    const confirmations = await Promise.all(candidates.map(submit));
    assert.deepEqual(confirmations.map(response=>response.status).sort(),[303,409]);
    const replacement = readConfirmation(confirmations.find(response=>response.status===303));
    assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM gcp_focus_batches WHERE captured_at=? AND undone_at IS NULL')
      .bind(nextInstant).first('n'),1);
    const undone = await post(focus+'?/undo',new URLSearchParams({batchId:replacement}));
    assert.equal(undone.status,303);
    assert.equal((await request(download(replacement))).status,404);
    assert.equal((await request(download(first))).status,200);
    const restored = await request(focus+'?batch='+first);
    assert.match(await restored.text(),/data-gcp-focus-batch-state="active"/);

    const focusCompare = focus+'?batch='+first+'&compare=1';
    assert.equal((await request(focusCompare,{})).status,303);
    assert.doesNotMatch(await (await request(focus+'?batch='+first)).text(),/data-gcp-focus-month-comparison-state/);
    assert.ok(/data-gcp-focus-month-comparison-state="missing_previous"/.test(await (await request(focusCompare)).text()),
      'The on-demand FOCUS comparison identifies the absent earlier month.');
    const previousFocusLine = {...line,BillingPeriodStart:'2026-09-01T00:00:00Z',BillingPeriodEnd:'2026-10-01T00:00:00Z',
      BilledCost:'0.25',EffectiveCost:'0',ContractedCost:'0',ListCost:'2',x_ExportTime:'2026-10-03T00:00:00Z'};
    const priorFocus = await confirm(await preview(content([previousFocusLine]),'2026-10-04T00:00:00Z',1,'2026-09'));
    const comparison = await request(focusCompare);
    assert.equal(comparison.status,200);
    assert.match(comparison.headers.get('cache-control'),/no-store/);
    const focusHtml = await comparison.text();
    assert.match(focusHtml,/data-gcp-focus-month-comparison-state="ready"/);
    assert.match(focusHtml,/data-gcp-focus-month-comparison-currency="USD"/);
    assert.doesNotMatch(focusHtml,/data-gcp-focus-month-comparison-currency="JPY"/);
    assert.ok(focusHtml.includes(priorFocus));
    assert.match(focusHtml,/0\.750000001/);
    assert.match(focusHtml,/data-gcp-focus-month-comparison-axis="effective"[^>]*data-gcp-focus-month-comparison-axis-state="unavailable"/);
    assert.equal((await post(focus+'?/undo',new URLSearchParams({batchId:priorFocus}))).status,303);
    assert.match(await (await request(focusCompare)).text(),/data-gcp-focus-month-comparison-state="missing_previous"/);

    const saveStandard = async (invoiceMonth,rows,capturedAt=instant) => {
      const body=content(rows.map(([cost_type,currency,cost,credit,fields])=>({billing_account_id:account,
        invoice:{month:invoiceMonth.replace('-','')},cost_type,currency,cost,credits:credit?[{amount:credit}]:[],
        usage_start_time:'2026-09-30T22:00:00Z',usage_end_time:'2026-09-30T23:00:00Z',export_time:'2026-11-02T00:00:00Z',...fields})));
      const preview=await post(standard+'?/preview',upload(body,capturedAt,rows.length,invoiceMonth));
      assert.equal(preview.status,200);
      const confirmation=(await preview.text()).match(/name="preview"\s+value="([^"]+)"/)?.[1];
      assert.ok(confirmation);
      const confirmed=await post(standard+'?/confirm',new URLSearchParams({preview:confirmation}));
      assert.equal(confirmed.status,303);
      return new URL(confirmed.headers.get('location'),base).searchParams.get('batch');
    };
    const dimensions=(id,description)=>({service:{id:'service-'+id,description},sku:{id:'shared-sku',description},
      project:{id:'project-'+id,name:description}});
    const rawMarker='synthetic-raw-only-marker';
    const olderId=await saveStandard('2026-09',[
      ['regular','USD','4','-2',dimensions('alpha','Previous synthetic label')],
      ['regular','USD','2',null,dimensions('beta','Shared synthetic label')],
      ['tax','USD','0.5']
    ]);
    const newerId=await saveStandard('2026-10',[
      ['regular','USD','7','-1',{...dimensions('alpha','Shared synthetic label'),labels:[{key:'fixture',value:rawMarker}]}],
      ['regular','USD','3',null,dimensions('beta','Shared synthetic label')],
      ['tax','USD','1.5'],
      ['regular','JPY','0']
    ]);
    const compare=standard+'?batch='+newerId+'&compare=1';
    assert.equal((await request(compare,{})).status,303);
    const ordinary=await request(standard+'?batch='+newerId);
    assert.equal(ordinary.status,200);
    assert.doesNotMatch(await ordinary.text(),/data-gcp-billing-month-comparison(?:[\s=>])/);
    const compared=await request(compare);
    assert.equal(compared.status,200);
    const comparedHtml=await compared.text();
    assert.match(comparedHtml,/data-gcp-billing-month-comparison(?:[\s=>])/);
    assert.match(comparedHtml,/data-gcp-billing-month-comparison-currency="USD"/);
    assert.doesNotMatch(comparedHtml,/data-gcp-billing-month-comparison-currency="JPY"/);
    assert.match(comparedHtml,/USD\s+10\.50/);
    assert.match(comparedHtml,/USD\s+4\.50/);
    assert.match(comparedHtml,/USD\s+6\.00/);
    assert.match(comparedHtml,new RegExp(olderId));
    const driverSection=/id="gcp-billing-cost-drivers"/;
    assert.doesNotMatch(comparedHtml,driverSection);
    const drivers=compare+'&drivers=1';
    assert.equal((await request(drivers,{})).status,303);
    for (const path of [standard+'?batch='+newerId+'&drivers=1',drivers+'&drivers=1',drivers+'&compare=1',
      focus+'?batch='+first+'&compare=1&drivers=1']) {
      const response=await request(path);
      assert.equal(response.status,200);
      assert.doesNotMatch(await response.text(),driverSection,path);
    }

    const viewer=token();
    await DB.batch([
      DB.prepare(`INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at)
        VALUES ('gcp-drivers-viewer','viewer','active','en','UTC','USD',?)`).bind(new Date().toISOString()),
      DB.prepare(`INSERT INTO workspace_member_sessions(token_hash,member_id,expires_at)
        VALUES (?,'gcp-drivers-viewer',?)`).bind(await digestToken(viewer),Date.now()+60*60_000)
    ]);
    const viewerHeaders={cookie:'finopsdeck_session='+viewer,accept:'text/html'};
    const driverResponse=await request(drivers,viewerHeaders);
    assert.equal(driverResponse.status,200);
    assert.match(driverResponse.headers.get('cache-control'),/no-store/);
    const driverHtml=await driverResponse.text();
    assert.match(driverHtml,driverSection);
    for (const dimension of ['services','skus','projects']) {
      assert.ok(driverHtml.includes('data-gcp-billing-driver-dimension="'+dimension+'"'),dimension);
    }
    for (const id of ['service-alpha','service-beta','project-alpha','project-beta']) {
      assert.equal([...driverHtml.matchAll(new RegExp('data-gcp-billing-driver-id="'+id+'"','g'))].length,1,id);
    }
    const alpha=driverHtml.match(/<tr\b[^>]*data-gcp-billing-driver-id="service-alpha"[^>]*>[\s\S]*?<\/tr>/)?.[0];
    assert.ok(alpha);
    const alphaAmounts=[...alpha.replace(/<!--[\s\S]*?-->/g,'')
      .matchAll(/<bdi\b[^>]*>\s*USD(?:\s|&nbsp;|&#160;|&#xA0;)+([\d.]+)\s*<\/bdi>/gi)].map(match=>match[1]);
    assert.deepEqual(alphaAmounts,
      ['6.00','2.00','4.00','3.00','1.00'],'the renamed service retains its prior net and signed credit change');
    const skuIds=[...driverHtml.matchAll(/data-gcp-billing-driver-id="([^"]*shared-sku[^"]*)"/g)].map(match=>match[1]);
    assert.equal(new Set(skuIds).size,2,'the same SKU ID is separate under each service ID');
    assert.ok(!driverHtml.includes(rawMarker),'driver data excludes unrelated raw source fields');
    assert.equal((await request(standard+'/'+newerId+'/export?part='+filename,viewerHeaders)).status,403);

    assert.doesNotMatch(await (await request(focus+'?batch='+first+'&compare=1')).text(),/data-gcp-billing-month-comparison/);
    assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM gcp_billing_batches').first('n'),2);

    const revision=await saveStandard('2026-09',[['regular','USD','4.5',null,dimensions('replacement','Revision label')]],nextInstant);
    const revisedHtml=await (await request(drivers)).text();
    assert.match(revisedHtml,/data-gcp-billing-driver-id="service-replacement"/);
    assert.equal((await post(standard+'?/undo',new URLSearchParams({batchId:revision}))).status,303);
    const restoredHtml=await (await request(drivers)).text();
    assert.match(restoredHtml,driverSection);
    assert.doesNotMatch(restoredHtml,/data-gcp-billing-driver-id="service-replacement"/);

    const openMonthId=await saveStandard('2026-11',[
      ['regular','USD','7','-1',dimensions('alpha','Open month label')]
    ],'2026-11-05T12:00:00Z');
    for (const flag of ['', '&drivers=1']) {
      const response=await request(standard+'?batch='+openMonthId+'&compare=1'+flag);
      assert.equal(response.status,200);
      const openMonthHtml=await response.text();
      assert.match(openMonthHtml,/data-gcp-billing-incomplete-months="current"/);
      assert.doesNotMatch(openMonthHtml,/data-gcp-billing-month-comparison-currency="USD"|data-gcp-billing-driver-id=/);
    }

    assert.equal((await post(standard+'?/undo',new URLSearchParams({batchId:olderId}))).status,303);
    const withoutEarlier=await request(drivers);
    assert.equal(withoutEarlier.status,200);
    const withoutEarlierHtml=await withoutEarlier.text();
    assert.doesNotMatch(withoutEarlierHtml,/data-gcp-billing-month-comparison-currency="USD"/);
    assert.doesNotMatch(withoutEarlierHtml,/data-gcp-billing-driver-id=/);
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
