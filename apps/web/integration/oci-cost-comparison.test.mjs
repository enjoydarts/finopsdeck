import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {cp,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createTestHarness,unstable_splitSqlQuery} from 'wrangler';
import {digestToken} from '../../../packages/core/src/security.ts';
import {ociCostAnalysisRef} from '../../../packages/providers/src/cost-mapping.ts';
import {formatAlertValue} from '../src/lib/alert-values.ts';

const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json',import.meta.url));
const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
const asOf = '2026-12-06T15:00:00.000Z';
const received = '2026-12-06T14:00:00.000Z';
const dayMs = 86_400_000;
const first = 'aa000000-0000-4000-a000-000000000001';
const second = 'bb000000-0000-4000-a000-000000000002';
const wrong = 'cc000000-0000-4000-a000-000000000003';
const missing = 'dd000000-0000-4000-a000-000000000004';
const tenantA = 'a'.repeat(64);
const tenantB = 'b'.repeat(64);
const token = () => randomBytes(32).toString('base64url');
const midnight = date => date+'T00:00:00.000Z';
const following = date => new Date(Date.parse(date)+dayMs).toISOString();
const sourceKey = date => JSON.stringify(['oci.daily_cost','account','USD',midnight(date),following(date)]);
const totals = report => report.comparisons.map(({currency,previous,current,delta})=>[currency,previous,current,delta]);

test('OCI comparison selects one saved tenancy across Costs, REST, MCP and Overview', {timeout:45_000},async () => {
  const config = JSON.parse(await readFile(built,'utf8'));
  const root = await mkdtemp(join(tmpdir(),'finopsdeck-oci-comparison-'));
  const bundle = join(root,'worker');
  const configPath = join(root,'wrangler.json');
  await cp(dirname(built),bundle,{recursive:true,filter:path=>!basename(path).startsWith('.dev.vars')});
  const entry = basename(config.main);
  config.main = join(bundle,'fixed-clock.mjs');
  config.assets.directory = resolve(dirname(built),config.assets.directory);
  await writeFile(config.main,`
    export {default} from ${JSON.stringify('./'+entry)};
    const ActualDate = Date;
    const now = ActualDate.parse(${JSON.stringify(asOf)});
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    };
    globalThis.fetch = async () => { throw new Error('Unexpected outbound request in OCI comparison fixture'); };
  `);
  await writeFile(configPath,JSON.stringify(config));
  const setupToken = token();
  const server = createTestHarness({root,workers:[{configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:token()}}]});
  try {
    const origin = (await server.listen()).url.origin;
    const {DB} = await server.getWorker().getEnv();
    for (const name of (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(name,migrations),'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement=>DB.prepare(statement)));
    }
    const request = (path,options) => server.fetch(origin+path,{redirect:'manual',...options});
    const setup = await request('/setup',{method:'POST',headers:{origin,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'en',timeZone:'Asia/Tokyo',displayCurrency:'USD'})});
    assert.equal(setup.status,303);
    const cookie = setup.headers.getSetCookie().map(line=>line.split(';',1)[0]).join('; ');
    assert.match(cookie,/finopsdeck_session=/);
    const browser = path => request(path,{headers:{cookie,accept:'text/html'}});
    const issued = await request('/settings?/createToken',{method:'POST',headers:{cookie,origin,accept:'application/json','x-sveltekit-action':'true'},
      body:new URLSearchParams({label:'OCI test read token',days:'1'})});
    assert.equal(issued.status,200);
    const action = await issued.json();
    assert.equal(action.type,'success');
    const values = JSON.parse(action.data);
    const readToken = values[values[0].token];
    assert.match(readToken,/^[A-Za-z0-9_-]{43}$/);
    const bearer = {authorization:'Bearer '+readToken};
    const viewerToken = token();
    const viewer = {cookie:'finopsdeck_session='+viewerToken};
    await DB.batch([
      DB.prepare(`INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at)
        VALUES ('oci-comparison-viewer','viewer','active','en','UTC','USD',?)`).bind(asOf),
      DB.prepare(`INSERT INTO workspace_member_sessions(token_hash,member_id,expires_at)
        VALUES (?,'oci-comparison-viewer',?)`).bind(await digestToken(viewerToken),Date.parse(asOf)+dayMs)
    ]);
    const apiPath = '/api/v1/cost-changes?provider=oci&period=day';
    const costsPath = '/costs/changes?provider=oci&period=day';
    const select = id => '&connectionId='+id;
    const selected = async (id,headers=bearer) => {
      const response = await request(apiPath+(id===undefined ? '' : select(id)),{headers});
      assert.equal(response.status,200,'OCI comparison accepts an authenticated saved connection UUID');
      return (await response.json()).data;
    };
    const mcp = (args,headers=bearer) => request('/mcp',{method:'POST',headers:{...headers,
      'content-type':'application/json',accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_cost_changes',arguments:{provider:'oci',period:'day',...args}}})});
    const dashboard = id => '/?provider=oci&connection='+id+'&section=billing&currency=USD&from=2026-12-01&to=2026-12-03';

    const connection = (id,provider,label) => DB.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
      VALUES (?,?,?,'connected','2026-11-01T00:00:00.000Z',0)`).bind(id,provider,label);
    const cost = (id,tenant,date,amount,at=received) => DB.prepare(`INSERT INTO cost_records
      (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,billing_currency,
       charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'oci/1','provider_api',?,?,'USD',?,?,?,'oci.daily_cost','daily','account','complete',?)`)
      .bind(id,sourceKey(date),ociCostAnalysisRef,tenant,midnight(date),following(date),amount,at);
    const detail = (id,date,service,serviceAmount,resource,resourceAmount) => DB.prepare(
      'INSERT INTO oci_cost_detail_receipts(connection_id,source_record_key,observed_at,details) VALUES (?,?,?,?)')
      .bind(id,sourceKey(date),received,JSON.stringify([['service','service/'+service,serviceAmount],['resource','resource/'+resource,resourceAmount]]));
    await DB.batch([
      connection(first,'oci','OCI Account Alpha'),connection(second,'oci','OCI Account Beta'),connection(wrong,'openai','Other provider fixture'),
      ...[1,2,3].flatMap(day=>{
        const date = '2026-11-0'+day;
        return [cost(first,tenantA,date,'1'),cost(second,tenantB,date,'0'),
          detail(first,date,'Alpha-service','1','Alpha-resource','0'),detail(second,date,'Beta-service','0','Beta-resource','0')];
      }),
      cost(first,tenantA,'2026-12-01','2'),cost(second,tenantB,'2026-12-01','0'),
      detail(first,'2026-12-01','Alpha-service','1','Alpha-resource','0'),detail(second,'2026-12-01','Beta-service','0','Beta-resource','0'),
      cost(first,tenantA,'2026-12-02','10'),cost(first,tenantA,'2026-12-03','13'),cost(first,tenantA,'2026-12-04','99'),
      cost(second,tenantB,'2026-12-02','0'),cost(second,tenantB,'2026-12-03','-0.125'),
      detail(first,'2026-12-02','Alpha-service','5','Alpha-resource','0'),detail(first,'2026-12-03','Alpha-service','7','Alpha-resource','3'),
      detail(second,'2026-12-02','Beta-service','0','Beta-resource','0'),detail(second,'2026-12-03','Beta-service','-0.125','Beta-resource','-0.125'),
      DB.prepare("INSERT INTO projects(id,name) VALUES ('oci-alpha','Alpha workload'),('oci-beta','Beta workload')"),
      DB.prepare(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
        VALUES (?,'oci-alpha','Alpha workload',5000,'2026-11-01T00:00:00.000Z'),
          (?,'oci-beta','Beta workload',10000,'2026-11-01T00:00:00.000Z')`).bind(first,second)
    ]);

    assert.equal((await request(apiPath+select(first))).status,401);
    assert.equal((await mcp({connectionId:first},{})).status,401);
    assert.equal((await request(costsPath+select(first))).status,303);
    const alpha = await selected(first.toUpperCase());
    assert.equal(alpha.state,'ready');
    assert.equal(alpha.connection.id,first);
    assert.deepEqual(alpha.windows,{previous:{start:'2026-12-02',end:'2026-12-03'},current:{start:'2026-12-03',end:'2026-12-04'}});
    assert.deepEqual(totals(alpha),[['USD','10','13','3']]);
    assert.deepEqual(await selected(first,viewer),alpha);
    const beta = await selected(second);
    assert.equal(beta.connection.id,second);
    assert.deepEqual(totals(beta),[['USD','0','-0.125','-0.125']]);
    assert.equal((await selected()).state,'ambiguous_scope');
    const comparison = alpha.comparisons[0];
    assert.deepEqual(comparison.services.items,[{id:'service/Alpha-service',label:'Alpha-service',previous:'5',current:'7',delta:'2'}]);
    assert.deepEqual(comparison.services.residual,{previous:'5',current:'6',delta:'1'});
    assert.deepEqual(comparison.resources.items,[{id:'resource/Alpha-resource',label:'Alpha-resource',previous:'0',current:'3',delta:'3'}]);
    assert.deepEqual(comparison.projects.items.map(({id,delta})=>[id,delta]),[['oci-alpha','1.5']]);
    assert.deepEqual(comparison.projects.residual,{previous:'5',current:'6.5',delta:'1.5'});
    assert.doesNotMatch(JSON.stringify(alpha),new RegExp(`${tenantA}|${tenantB}|Beta-(service|resource)|Beta workload`));
    for (const [connectionId,expected] of [[first.toUpperCase(),alpha],[second,beta]]) {
      const nativeMcp = await mcp({connectionId});
      assert.equal(nativeMcp.status,200);
      assert.deepEqual((await nativeMcp.json()).result.structuredContent.data,expected);
    }
    const noSelection = await mcp({});
    assert.equal((await noSelection.json()).result.structuredContent.data.state,'ambiguous_scope');
    const mcpInvalid = await mcp({connectionId:'not-a-uuid'});
    assert.equal(mcpInvalid.status,200);
    assert.equal((await mcpInvalid.json()).result.isError,true);
    for (const invalid of ['', 'not-a-uuid',first+select(second)]) {
      assert.equal((await request(apiPath+select(invalid),{headers:bearer})).status,400);
      assert.equal((await browser(costsPath+select(invalid))).status,400);
    }
    for (const id of [wrong,missing]) {
      const unavailable = await selected(id);
      assert.equal(unavailable.state,'no_connection');
      assert.deepEqual(unavailable.comparisons,[]);
      assert.equal((await (await mcp({connectionId:id})).json()).result.structuredContent.data.state,'no_connection');
      assert.match(await (await browser(costsPath+select(id))).text(),/data-oci-comparison-state="no_connection"/);
    }
    const choose = await (await browser(costsPath)).text();
    assert.match(choose,/data-oci-comparison-state="ambiguous_scope"/);
    assert.match(choose,/Choose the OCI connection to compare\./);

    for (const [id,label,amount,subtotal,monthlyDelta] of [
      [first,'OCI Account Alpha','13','25','22'],[second,'OCI Account Beta','-0.125','-0.125','-0.125']
    ]) {
      const page = await browser(costsPath+select(id));
      assert.equal(page.status,200);
      const html = await page.text();
      assert.match(html,/<select\b[^>]*name="connectionId"/);
      const option = [...html.matchAll(/<option\b[^>]*>/g)].find(([tag])=>tag.includes(`value="${id}"`));
      assert.match(option?.[0] ?? '',/\sselected(?:=""|[\s>])/);
      assert.ok(html.includes(label));
      assert.ok(html.includes(formatAlertValue('en',amount,'USD','money')));
      const source = [...html.matchAll(/<a\b[^>]*data-oci-comparison-source[^>]*>/g)].find(([tag])=>tag.includes(`/dashboards/oci?connection=${id}`));
      assert.ok(source,'Costs links to the selected OCI Dashboard');
      const overview = await browser(dashboard(id));
      assert.equal(overview.status,200);
      const scoped = await overview.text();
      assert.match(scoped,/id="overview-scoped-spend" data-overview-spend-state="ready"/);
      assert.ok(scoped.includes(`data-overview-spend-total="${subtotal}"`));
      assert.ok(scoped.includes(`data-overview-spend-comparison-delta="${monthlyDelta}"`));
      const detailLink = scoped.match(/<a\b[^>]*data-oci-comparison-detail[^>]*>/)?.[0]?.match(/href="([^"]+)"/)?.[1];
      assert.ok(detailLink,'Scoped Overview links to the selected OCI services comparison');
      const detailUrl = new URL(detailLink.replaceAll('&amp;','&'),origin);
      assert.deepEqual(Object.fromEntries(detailUrl.searchParams),{provider:'oci',period:'monthToDate',currency:'USD',dimension:'services',connectionId:id});
      assert.equal(detailUrl.hash,'#cost-change-USD-services');
      const detailPage = await browser(detailUrl.pathname+detailUrl.search);
      assert.equal(detailPage.status,200);
      const rendered = await detailPage.text();
      assert.match(rendered,/data-cost-change-focus="services"/);
      assert.ok(rendered.includes(id===first ? 'Alpha-service' : 'Beta-service'));
      assert.ok(!rendered.includes(id===first ? 'Beta-service' : 'Alpha-service'));
    }

    const reviseTenancy = DB.prepare('UPDATE cost_records SET billing_account_key=? WHERE connection_id=? AND source_record_key=?');
    await reviseTenancy.bind(tenantB,first,sourceKey('2026-12-03')).run();
    const mixed = await selected(first);
    assert.equal(mixed.state,'ambiguous_scope');
    assert.deepEqual(mixed.comparisons,[]);
    assert.match(await (await browser(costsPath+select(first))).text(),/Choose a connection with history from the same OCI tenancy in both periods\./);
    assert.match(await (await browser(dashboard(first))).text(),/data-overview-spend-state="ambiguous_scope"/);
    await reviseTenancy.bind(tenantA,first,sourceKey('2026-12-03')).run();
    await DB.prepare(`UPDATE cost_records SET billing_account_key=?, reported_cost=CASE source_record_key WHEN ? THEN '10' ELSE '13' END
      WHERE connection_id=? AND source_record_key IN (?,?)`).bind(tenantA,sourceKey('2026-12-02'),second,
        sourceKey('2026-12-02'),sourceKey('2026-12-03')).run();
    assert.deepEqual(totals(await selected(first)),totals(alpha));
    await DB.prepare("UPDATE cost_records SET reported_cost='71', observed_at='2026-12-06T14:30:00.000Z' WHERE connection_id=? AND source_record_key=?")
      .bind(second,sourceKey('2026-12-03')).run();
    const missingCurrent = async () => {
      const report = await selected(first);
      assert.equal(report.state,'unavailable');
      assert.deepEqual(report.comparisons,[]);
      assert.deepEqual(report.gaps,[{currency:'USD',currentObservedDays:0,previousObservedDays:1}]);
    };
    await missingCurrent();
    assert.match(await (await browser(dashboard(first))).text(),/data-overview-spend-state="partial"/);
    const missingPage = await (await browser(costsPath+select(first))).text();
    assert.match(missingPage,/data-oci-comparison-state="unavailable"/);
    const link = [...missingPage.matchAll(/<a\b[^>]*data-oci-comparison-history[^>]*>/g)].find(([tag])=>tag.includes(`#history-import-title`));
    assert.ok(link?.[0].includes(`/connections/${first}#history-import-title`));
    await DB.prepare('DELETE FROM cost_records WHERE connection_id=? AND source_record_key=?').bind(first,sourceKey('2026-12-03')).run();
    await missingCurrent();
    await DB.prepare('DELETE FROM connections WHERE id=?').bind(second).run();
    await cost(first,tenantA,'2026-12-03','13','2026-12-05T23:59:59.999Z').run();
    await missingCurrent();
    await DB.prepare("UPDATE cost_records SET observed_at='2026-12-06T00:00:00.000Z' WHERE connection_id=? AND source_record_key=?")
      .bind(first,sourceKey('2026-12-03')).run();
    assert.deepEqual(totals(await selected()),totals(alpha));
    for (const id of [wrong,missing]) {
      const unavailable = await selected(id);
      assert.equal(unavailable.state,'no_connection');
      assert.deepEqual(unavailable.comparisons,[]);
      assert.match(await (await browser(costsPath+select(id))).text(),/data-oci-comparison-state="no_connection"/);
    }
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
