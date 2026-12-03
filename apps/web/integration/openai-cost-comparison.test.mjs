import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createTestHarness,unstable_splitSqlQuery} from 'wrangler';
import {getCostChangeWindows} from '../../../packages/pricing/src/cost-changes.ts';
import {openaiOrganizationCostRef} from '../../../packages/providers/src/cost-mapping.ts';
import {formatAlertValue} from '../src/lib/alert-values.ts';

const workspace = fileURLToPath(new URL('..',import.meta.url));
const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
const token = () => randomBytes(32).toString('base64url');
const dayMs = 86_400_000;
const connectionId = 'e9000000-0000-4000-8000-000000000007';
const otherId = 'e9000000-0000-4000-8000-000000000008';

test('OpenAI saved daily costs agree across the dashboard, REST and MCP', {timeout:30_000}, async () => {
  const built = join(workspace,'.svelte-kit/cloudflare/worker/wrangler.json');
  const config = JSON.parse(await readFile(built,'utf8'));
  config.main = resolve(dirname(built),config.main);
  config.assets.directory = resolve(dirname(built),config.assets.directory);
  const root = await mkdtemp(join(tmpdir(),'finopsdeck-openai-compare-'));
  const configPath = join(root,'wrangler.json');
  const setupToken = token();
  await writeFile(configPath,JSON.stringify(config));
  const server = createTestHarness({root,workers:[{configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:token()}}]});
  try {
    const base = (await server.listen()).url.origin;
    const {DB} = await server.getWorker().getEnv();
    const files = (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = await readFile(new URL(file,migrations),'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement=>DB.prepare(statement)));
    }
    const request = (path,options) => server.fetch(new URL(path,base).href,{redirect:'manual',...options});
    const setup = await request('/setup',{method:'POST',headers:{origin:base,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'ja',timeZone:'Asia/Tokyo',displayCurrency:'USD'})});
    assert.equal(setup.status,303);
    const cookie = setup.headers.getSetCookie().map(line=>line.split(';',1)[0]).join('; ');
    assert.match(cookie,/finopsdeck_session=/);
    const browser = path => request(path,{headers:{cookie,accept:'text/html'}});
    const issued = await request('/settings?/createToken',{method:'POST',
      headers:{origin:base,cookie,'x-sveltekit-action':'true',accept:'application/json'},
      body:new URLSearchParams({label:'Worker integration',days:'1'})});
    assert.equal(issued.status,200);
    const action = await issued.json();
    assert.equal(action.type,'success');
    const values = JSON.parse(action.data);
    const readToken = values[values[0].token];
    assert.match(readToken,/^[A-Za-z0-9_-]{43}$/);
    const bearer = {authorization:'Bearer '+readToken};

    const midnight = Date.parse(new Date().toISOString().slice(0,10));
    const observedAt = new Date(Math.max(Date.now(),midnight+1)).toISOString();
    const periodAsOf = new Date(observedAt);
    const previous = new Date(midnight-2*dayMs).toISOString();
    const current = new Date(midnight-dayMs).toISOString();
    const previousReceipt = new Date(midnight).toISOString();
    const exact = '6.250000000000000001';
    const readings = new Map([[previous,'0'],[current,exact]]);
    const month = getCostChangeWindows('monthToDate',periodAsOf);
    for (const window of month ? [month.current,month.previous] : []) {
      for (let day = Date.parse(window.start); day < Date.parse(window.end); day += dayMs) {
        const iso = new Date(day).toISOString();
        if (!readings.has(iso)) readings.set(iso,'1');
      }
    }
    const insertConnection = id => DB.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      VALUES (?,'openai','Synthetic OpenAI cost coverage','paused',?,0)`).bind(id,observedAt);
    const insertReading = (day,amount,receipt = observedAt,currency = 'USD') => DB.prepare(`INSERT INTO cost_records
      (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,charge_period_start,charge_period_end,
        reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'openai/1','provider_api',?,?,?,?,?,'openai.daily_cost','daily','account','complete',?)`)
      .bind(connectionId,currency+':'+day,openaiOrganizationCostRef,currency,day,new Date(Date.parse(day)+dayMs).toISOString(),amount,receipt);
    await DB.batch([insertConnection(connectionId),...Array.from(readings,([day,value])=>insertReading(day,value)),
      insertReading(current,'9921',previousReceipt,'EUR')]);

    const changes = '/costs/changes?provider=openai&period=day';
    const api = '/api/v1/cost-changes?provider=openai&period=day';
    const scope = '&connectionId='+connectionId;
    if (month) {
      const overview = await (await browser('/')).text();
      assert.match(overview,/data-comparison-provider="openai" data-comparison-state="ready"/);
      assert.match(overview,new RegExp('provider=openai&amp;period=monthToDate&amp;connectionId='+connectionId));
    }
    const staleBookmark = await browser(changes+'&connectionId='+otherId);
    assert.equal(staleBookmark.status,200);
    assert.doesNotMatch(await staleBookmark.text(),/name="connectionId"/);
    await insertConnection(otherId).run();

    const readComparison = async (query = '') => {
      const response = await request(api+query,{headers:bearer});
      assert.equal(response.status,200);
      return (await response.json()).data;
    };
    assert.equal((await request(api)).status,401);
    assert.equal((await readComparison()).state,'ambiguous_scope');
    assert.equal((await readComparison('&connectionId='+otherId)).state,'unavailable');
    assert.equal((await request(api+'&connectionId=unknown',{headers:bearer})).status,400);
    const report = await readComparison(scope);
    assert.deepEqual(report.comparisons.map(({currency,current,previous,delta})=>[currency,current,previous,delta]),
      [['USD',exact,'0',exact]]);
    assert.deepEqual(report.gaps,[{currency:'EUR',currentObservedDays:0,previousObservedDays:0}]);
    const mcp = await request('/mcp',{method:'POST',
      headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_cost_changes',
        arguments:{provider:'openai',period:'day',connectionId:connectionId.toUpperCase()}}})});
    assert.equal(mcp.status,200);
    assert.deepEqual((await mcp.json()).result.structuredContent.data,report);
    const page = await browser(changes+scope);
    assert.equal(page.status,200);
    const html = await page.text();
    assert.match(html,/name="connectionId"/);
    assert.match(html,new RegExp('/dashboards/openai\\?connection='+connectionId));
    assert.ok(html.includes(formatAlertValue('ja',exact,'USD','money')));
    await DB.prepare('INSERT INTO openai_daily_cost_absences VALUES (?,?,?)').bind(connectionId,current.slice(0,10),observedAt).run();
    assert.deepEqual((await readComparison(scope)).comparisons,[]);
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
