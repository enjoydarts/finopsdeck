import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';

const fixtureNow = '2026-12-05T16:00:00.000Z';
const connectionId = 'e9000000-0000-4000-8000-000000000039';
const otherId = 'e9000000-0000-4000-8000-000000000049';
const unknownId = 'e9000000-0000-4000-8000-000000000059';
const token = () => randomBytes(32).toString('base64url');

test('OpenRouter cost comparison and alert settings SSR keep the selected account and link to its evidence', {timeout:30_000}, async () => {
  const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
  const config = JSON.parse(await readFile(built, 'utf8'));
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-openrouter-compare-ui-'));
  const configPath = join(root, 'wrangler.json');
  const bundle = join(root, 'worker');
  await cp(dirname(built), bundle, {recursive:true});
  const fixture = join(bundle, 'fixed-clock.mjs');
  await writeFile(fixture, `
    export { default } from ${JSON.stringify('./' + basename(config.main))};
    const ActualDate = Date;
    const now = ActualDate.parse(${JSON.stringify(fixtureNow)});
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    };
  `);
  config.main = fixture;
  const setupToken = token();
  await writeFile(configPath, JSON.stringify(config));
  const server = createTestHarness({root,workers:[{configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:token()}}]});
  try {
    const base = (await server.listen()).url.origin;
    const {DB} = await server.getWorker().getEnv();
    const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    const setup = await server.fetch(base + '/setup', {method:'POST',redirect:'manual',headers:{origin:base,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'ja',timeZone:'Asia/Tokyo',displayCurrency:'USD'})});
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    async function page(path) {
      const response = await server.fetch(base + path, {headers:{cookie,accept:'text/html'}});
      assert.equal(response.status, 200);
      const html = await response.text();
      return html.slice(html.indexOf('<main '), html.indexOf('</main>'));
    }
    const changes = '/costs/changes?provider=openrouter&period=day';
    const scope = '&connectionId=' + connectionId;
    const insertConnection = (id, provider, label) => DB.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      VALUES (?,?,?,'connected',?,0)`).bind(id,provider,label,fixtureNow);
    await DB.batch([insertConnection(connectionId,'openrouter','Synthetic OpenRouter billing account'),
      insertConnection(otherId,'openai','Other provider account')]);

    const settingsPath = '/alerts/rules?/saveOpenRouterAnomaly';
    const checkbox = async () => {
      const html = await page('/alerts/rules');
      const form = html.match(/<form[^>]*action="\?\/saveOpenRouterAnomaly"[^>]*>[\s\S]*?<\/form>/)?.[0];
      assert.ok(form);
      assert.match(form, /type="hidden" name="openrouterGroupField" value="1"/);
      assert.match(form, /<label[^>]*>\s*<input[^>]*name="openrouterGroupEnabled"[^>]*>[\s\S]*?モデル/);
      assert.match(form, /id="openrouter-group-description"/);
      const input = form.match(/<input[^>]*name="openrouterGroupEnabled"[^>]*>/)?.[0];
      assert.ok(input);
      assert.match(input, /aria-describedby="openrouter-group-description"/);
      return input;
    };
    const saveSettings = async (fields, status = 200) => {
      const response = await server.fetch(base + settingsPath, {method:'POST',headers:{
        cookie,origin:base,accept:'application/json','x-sveltekit-action':'true'
      },body:new URLSearchParams(fields)});
      const result = await response.json();
      assert.equal(response.status,status,JSON.stringify(result));
      assert.equal(result.type,status === 200 ? 'success' : 'failure',JSON.stringify(result));
    };
    const currentSelection = {openrouterConnection:connectionId};
    const groupFields = {...currentSelection,openrouterGroupField:'1'};
    const optedIn = {...groupFields,openrouterGroupEnabled:'1'};
    assert.match(await checkbox(), /\bdisabled\b/);
    assert.doesNotMatch(await checkbox(), /\bchecked\b/);
    const unauthorized = await server.fetch(base + settingsPath, {method:'POST',redirect:'manual',
      headers:{origin:base,accept:'text/html'},body:new URLSearchParams(optedIn)});
    assert.equal(unauthorized.status,303);
    assert.equal(unauthorized.headers.get('location'),'/login');
    await saveSettings(currentSelection);
    assert.doesNotMatch(await checkbox(), /\b(?:disabled|checked)\b/);
    await saveSettings(optedIn);
    assert.match(await checkbox(), /\bchecked\b/);
    await saveSettings(currentSelection);
    assert.match(await checkbox(), /\bchecked\b/);
    await saveSettings({...groupFields,openrouterGroupEnabled:'on'},400);
    await saveSettings(Object.entries(optedIn).concat([['openrouterGroupEnabled','1']]),400);
    await saveSettings(Object.entries(optedIn).concat([['openrouterGroupField','1']]),400);
    await saveSettings({...optedIn,openrouterGroupField:'0'},400);
    await saveSettings({...currentSelection,openrouterGroupEnabled:'1'},400);
    await saveSettings({...optedIn,openrouterConnection:otherId},400);
    assert.match(await checkbox(), /\bchecked\b/);
    await saveSettings(groupFields);
    assert.doesNotMatch(await checkbox(), /\bchecked\b/);
    await saveSettings(optedIn);
    await saveSettings({...optedIn,openrouterConnection:''});
    const disabled = await checkbox();
    assert.match(disabled, /\bdisabled\b/);
    assert.doesNotMatch(disabled, /\bchecked\b/);

    const empty = await page(changes + scope);
    assert.match(empty, /<option value="openrouter" selected(?:="")?>/);
    assert.match(empty, new RegExp('/connections/' + connectionId + '#history-import-title'));
    assert.match(empty, /30 日/);
    assert.match(empty, /datetime="2026-12-04"/);

    const metric = 'openrouter.daily_inference_cost';
    const source = 'https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint';
    for (const month of ['11', '12']) {
      for (const day of ['01', '02', '03', '04']) {
        const date = '2026-' + month + '-' + day;
        const start = date + 'T00:00:00.000Z';
        const end = new Date(Date.parse(start) + 86_400_000).toISOString();
        const amount = month === '11' ? '1.25' : '3.5';
        const breakdowns = [[['Example Serving Provider',amount]],[['namespace/model-permaslug',amount]]];
        await DB.batch([
          DB.prepare(`INSERT INTO cost_records
            (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,
             charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
            VALUES (?,?,'openrouter/2','provider_api',?,'USD',?,?,?,?,'daily','account','complete',?)`)
            .bind(connectionId,JSON.stringify([metric,'account','USD',start,end]),source,start,end,amount,metric,fixtureNow),
          DB.prepare('INSERT INTO openrouter_activity_receipts(connection_id,charge_date,observed_at,credit_amount,breakdowns) VALUES (?,?,?,?,?)')
            .bind(connectionId,date,fixtureNow,amount,JSON.stringify(breakdowns))
        ]);
      }
    }
    const ready = await page(changes + scope);
    assert.match(ready, /報告されたクレジット消費額/);
    assert.match(ready, /id="cost-change-USD"/);
    assert.match(ready, /id="cost-change-USD-services"[^>]*>推論事業者別/);
    assert.match(ready, /<th scope="row">Example Serving Provider/);
    assert.match(ready, /id="cost-change-USD-resources"[^>]*>モデル別/);
    assert.match(ready, /<th scope="row">namespace\/model-permaslug/);

    const openedDay = '2026-12-04';
    const incidents = [
      ['e9000000-0000-4000-8000-000000000019', 'provider', 'Serving <A>', /推論事業者\s*· Serving &lt;A(?:>|&gt;)/],
      ['e9000000-0000-4000-8000-000000000029', 'model', 'namespace/model-permaslug', /モデル\s*· namespace\/model-permaslug/]
    ];
    const openingAssessment = JSON.stringify({kind:'spike',expected:'1',observed:'3.5',delta:'2.5',
      baseline:{start:'2026-11-06',end:'2026-12-03',usableDays:7}});
    for (const [id, kind, label] of incidents) {
      const groupId = kind + '/' + encodeURIComponent(label);
      await DB.prepare(`INSERT INTO cost_anomaly_incidents (id,connection_id,metric_id,currency,opened_day,opened_at,
        opening_assessment,recovery_threshold,last_anomaly_day,openrouter_group_kind,openrouter_group_id,
        openrouter_group_label,openrouter_group_last_day,openrouter_group_last_receipt_at,openrouter_group_generation)
        VALUES (?,?,?,'USD',?,?,?,'1',?,?,?,?,?,?,0)`)
        .bind(id,connectionId,metric + '/' + groupId,openedDay,fixtureNow,openingAssessment,openedDay,kind,groupId,label,
          openedDay,fixtureNow).run();
    }
    const costIncidents = (await page('/costs')).replaceAll(/<!--[\s\S]*?-->/g, '');
    for (const [id, , , scopeLabel] of incidents) {
      const row = costIncidents.match(new RegExp('<tr id="cost-anomaly-' + id + '"[^>]*>[\\s\\S]*?</tr>'))?.[0];
      assert.ok(row);
      assert.match(row, scopeLabel);
      assert.match(row, /datetime="2026-12-04"[^>]*>[^<]*<\/time>\s*· UTC/);
      assert.ok(row.includes('/costs?openrouterAnomaly=1&amp;openrouterConnection=' + connectionId +
        '&amp;openrouterDate=' + openedDay + '#openrouter-cost-anomaly-title'));
      assert.ok(row.includes('aria-describedby="cost-anomaly-scope-' + id + '"'));
      assert.doesNotMatch(row, /<A>/);
    }

    const unitCostPath = '/costs/openrouter-unit-cost';
    const unitScope = '?from=2026-12-03&to=2026-12-04' + scope;
    assert.equal((await server.fetch(base + unitCostPath,{redirect:'manual'})).status,303);
    assert.match(await page('/costs'),/href="\/costs\/openrouter-unit-cost"/);
    const counts = [];
    for (const [day,requests,prompt,completion] of [
      ['2026-12-03','3','300','300'],['2026-12-04','7','200','200']
    ]) {
      const start = day + 'T00:00:00.000Z';
      const end = new Date(Date.parse(start)+86_400_000).toISOString();
      for (const [name,unit,value] of [
        ['daily_requests','requests',requests],['daily_prompt_tokens','tokens',prompt],['daily_completion_tokens','tokens',completion]
      ]) counts.push(DB.prepare(`INSERT INTO observations (connection_id,metric_id,resource_id,kind,unit,value,currency,
        source,quality,coverage,completeness,observed_at,period_start,period_end)
        VALUES (?,?,'account','period_total',?,?,'','api','actual','account','complete',?,?,?)`)
        .bind(connectionId,'openrouter.'+name,unit,value,fixtureNow,start,end));
    }
    await DB.batch(counts);
    const unitCosts = await page(unitCostPath + unitScope);
    assert.match(unitCosts,/data-credit-spend="7"/);
    assert.match(unitCosts,/data-unit-cost="unitCost.perRequest" data-unit-value="0\.7"/);
    assert.match(unitCosts,/data-unit-cost="unitCost.perThousandTokens" data-unit-value="7"/);
    assert.match(unitCosts,/入出力 1,000 トークン/);
    assert.doesNotMatch(await page(unitCostPath + '?connectionId='+otherId),/data-unit-value/);
    assert.doesNotMatch(await page(unitCostPath + unitScope + scope),/data-unit-value/);
    assert.match(await page(unitCostPath + '?from=2026-12-04&to=2026-12-05' + scope),/完了済みの UTC 日/);
    const missingQuantity = await page(unitCostPath + '?from=2026-12-01&to=2026-12-04' + scope);
    assert.match(missingQuantity,/data-credit-spend="14"/);
    assert.doesNotMatch(missingQuantity,/data-unit-value/);
    assert.match(await page(unitCostPath + '?from=2026-11-30&to=2026-12-04' + scope),/確認済みの費用が 1 日分不足/);

    for (const invalid of ['', 'invalid', otherId, unknownId, connectionId + scope]) {
      const html = await page(changes + '&connectionId=' + invalid);
      assert.match(html, /<select name="connectionId"[^>]* required(?:="")?[^>]*>/);
      assert.match(html, new RegExp('<option value="' + connectionId + '">'));
      assert.doesNotMatch(html, /<th scope="row">Example Serving Provider|\/dashboards\/openrouter\?connection=/);
    }

    const updateBreakdown = DB.prepare("UPDATE openrouter_activity_receipts SET breakdowns=? WHERE connection_id=? AND charge_date='2026-12-04'");
    await updateBreakdown.bind(JSON.stringify([null,[['namespace/model-permaslug','3.5']]]),connectionId).run();
    const modelOnly = await page(changes + scope);
    assert.match(modelOnly, /id="cost-change-USD"/);
    assert.match(modelOnly, /内訳を表示するには/);
    assert.match(modelOnly, /<th scope="row">namespace\/model-permaslug/);
    assert.doesNotMatch(modelOnly, /<th scope="row">Example Serving Provider/);
    await updateBreakdown.bind(JSON.stringify([[['Example Serving Provider','3.5']],[['namespace/model-permaslug','3.5']]]),connectionId).run();

    const overview = await page('/?breakdown=all');
    assert.match(overview,/data-comparison-provider="openrouter" data-comparison-state="ready"/);
    assert.match(overview,new RegExp('provider=openrouter&amp;period=monthToDate&amp;dimension=services&amp;currency=USD&amp;connectionId=' +
      connectionId + '#cost-change-USD-services'));
    const focused = await page('/costs/changes?provider=openrouter&period=monthToDate&currency=USD&dimension=services' + scope);
    assert.match(focused, /data-cost-change-focus="services"/);
    assert.match(focused, /<th scope="row">Example Serving Provider/);
    assert.doesNotMatch(focused, /id="cost-change-USD-resources"/);
  } finally {
    await server.close();
    await rm(root, {force:true,recursive:true});
  }
});
