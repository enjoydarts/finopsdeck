import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { githubPersonalSummaryUrl } from '../../../packages/providers/github/billing.ts';

const at = '2026-12-04T16:00:00.000Z';
const openedDay = '2026-12-03';
const primary = 'b6000000-0000-4000-8000-000000000001';
const other = 'b6000000-0000-4000-8000-000000000002';
const productIncident = 'b6000000-0000-4000-8000-000000000003';
const actionsProduct = 'product/actions%20%3Cexample%3E';
const earlierIncident = 'b6000000-0000-4000-8000-000000000004';
const token = () => randomBytes(32).toString('base64url');

test('GitHub product incident settings and dated evidence render for the authenticated admin', {timeout:30_000}, async () => {
  const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-github-product-ui-'));
  const bundle = join(root, 'worker');
  const configPath = join(root, 'wrangler.json');
  await cp(dirname(built), bundle, {recursive:true,filter:path=>!basename(path).startsWith('.dev.vars')});
  const fixture = join(bundle, 'fixed-clock.mjs');
  await writeFile(fixture, `
    export { default } from ${JSON.stringify('./' + basename(config.main))};
    const ActualDate = Date;
    const now = ActualDate.parse(${JSON.stringify(at)});
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    };
  `);
  config.main = fixture;
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  const setupToken = token();
  await writeFile(configPath, JSON.stringify(config));
  const server = createTestHarness({root,workers:[{configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:token()}}]});
  try {
    const {url} = await server.listen();
    url.hostname = '127.0.0.1';
    const base = url.origin;
    const {DB} = await server.getWorker().getEnv();
    const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement=>DB.prepare(statement)));
    }
    const setup = await server.fetch(base + '/setup', {method:'POST',redirect:'manual',headers:{origin:base,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'ja',timeZone:'Asia/Tokyo',displayCurrency:'USD'})});
    assert.equal(setup.status,303);
    const cookie = setup.headers.getSetCookie().map(line=>line.split(';',1)[0]).join('; ');
    assert.match(cookie,/finopsdeck_session=/);

    const metric = 'github.daily_metered_cost';
    const from = openedDay + 'T00:00:00.000Z';
    const to = '2026-12-04T00:00:00.000Z';
    const payer = await accountKey('github','user/7');
    for (const [id,label,user] of [[primary,'Synthetic primary GitHub account','user/7'],[other,'Alternate GitHub account','user/8']]) {
      await DB.batch([
        DB.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,last_collected_at)
          VALUES (?,'github',?,'connected',?,0,?)`).bind(id,label,at,at),
        DB.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,
          source_type,source_ref,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_cost,
          metric_id,grain,scope,completeness,observed_at)
          VALUES (?,?,'github/1','provider_api',?,?,'USD',?,?,'3.5',?,'daily','account','complete',?)`)
          .bind(id,JSON.stringify([metric,user,'USD',from,to]),githubPersonalSummaryUrl,await accountKey('github',user),from,to,metric,at)
      ]);
    }

    async function page(path) {
      const response = await server.fetch(base + path,{headers:{cookie,accept:'text/html'}});
      assert.equal(response.status,200,path);
      const html = await response.text();
      return html.slice(html.indexOf('<main '),html.indexOf('</main>')).replaceAll(/<!--[\s\S]*?-->/g,'');
    }
    async function checkbox() {
      const html = await page('/alerts/rules');
      const form = html.match(/<form[^>]*action="\?\/saveGitHubAnomaly"[^>]*>[\s\S]*?<\/form>/)?.[0];
      assert.ok(form);
      assert.match(form,/type="hidden" name="githubProductField" value="1"/);
      const description = form.match(/id="github-product-description"[^>]*>([^<]+)/)?.[1];
      assert.match(description ?? '',/USD/);
      assert.match(description ?? '',/16/);
      const input = form.match(/<input[^>]*name="githubProductEnabled"[^>]*>/)?.[0];
      assert.ok(input);
      assert.match(input,/aria-describedby="github-product-description"/);
      return input;
    }
    const savePath = '/alerts/rules?/saveGitHubAnomaly';
    async function save(fields,status = 200) {
      const response = await server.fetch(base + savePath,{method:'POST',headers:{cookie,origin:base,
        accept:'application/json','x-sveltekit-action':'true'},body:new URLSearchParams(fields)});
      const result = await response.json();
      assert.equal(response.status,status,JSON.stringify(result));
      assert.equal(result.type,status === 200 ? 'success' : 'failure',JSON.stringify(result));
    }
    const select = {githubConnection:primary};
    const optIn = {...select,githubProductField:'1',githubProductEnabled:'1'};
    const unauthorized = await server.fetch(base + savePath,{method:'POST',redirect:'manual',headers:{origin:base,accept:'text/html'},
      body:new URLSearchParams(optIn)});
    assert.equal(unauthorized.status,303);
    assert.equal(unauthorized.headers.get('location'),'/login');
    assert.match(await checkbox(),/\bdisabled\b/);
    assert.doesNotMatch(await checkbox(),/\bchecked\b/);
    await save(select);
    assert.doesNotMatch(await checkbox(),/\b(?:disabled|checked)\b/);
    await save(optIn);
    assert.match(await checkbox(),/\bchecked\b/);
    await save(select);
    assert.match(await checkbox(),/\bchecked\b/);
    for (const fields of [
      {...optIn,githubProductEnabled:'on'}, {...optIn,githubProductField:'0'},
      {...select,githubProductEnabled:'1'}, {...optIn,githubProductConnection:'invalid'},
      [...Object.entries(optIn),['githubProductField','1']], [...Object.entries(optIn),['githubProductEnabled','1']],
      [...Object.entries(optIn),['githubProductConnection',primary],['githubProductConnection',primary]]
    ]) await save(fields,400);
    assert.match(await checkbox(),/\bchecked\b/);
    await save({...optIn,githubConnection:other,githubProductConnection:primary});
    assert.doesNotMatch(await checkbox(),/\bchecked\b/,'a form without JavaScript keeps a previous checkbox tied to its account');
    await save({...optIn,githubConnection:other,githubProductConnection:other});
    assert.match(await checkbox(),/\bchecked\b/);
    await save({...optIn,githubConnection:''});
    assert.match(await checkbox(),/\bdisabled\b/);
    assert.doesNotMatch(await checkbox(),/\bchecked\b/);
    await save(optIn);

    const exactAmount = '3.500000000000000001';
    const assessment = JSON.stringify({kind:'spike',expected:'1',observed:exactAmount,delta:'2.500000000000000001',
      baseline:{start:'2026-11-05',end:'2026-12-02',usableDays:7}});
    const insertIncident = DB.prepare(`INSERT INTO cost_anomaly_incidents (id,connection_id,metric_id,currency,billing_account_key,
      opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,github_product_id,github_product_label,
      github_product_last_day,github_product_last_receipt_at,github_product_generation,github_product_last_connection_id)
      VALUES (?,?,?,'USD',?,?,?,?,'1',?,?,?,?,?,0,?)`);
    for (const [id,product,label,openedAt] of [
      [productIncident,actionsProduct,'Actions <example>',at],
      [earlierIncident,'product/packages','Packages','2026-12-04T15:00:00.000Z']
    ]) {
      await insertIncident.bind(id,primary,metric+'/'+product,payer,openedDay,openedAt,assessment,
        openedDay,product,label,openedDay,at,primary).run();
    }
    const costs = await page('/costs?incident=' + productIncident);
    const row = costs.match(new RegExp('<tr id="cost-anomaly-' + productIncident + '"[^>]*>[\\s\\S]*?</tr>'))?.[0];
    assert.ok(row);
    assert.match(row,/製品 · Actions &lt;example(?:>|&gt;)/);
    assert.doesNotMatch(row,/<example>/);
    assert.ok(row.includes(exactAmount));
    assert.match(row,/datetime="2026-12-03"[^>]*>[^<]*<\/time>\s*· UTC/);
    assert.ok(row.includes('aria-describedby="cost-anomaly-scope-' + productIncident + '"'));
    const evidence = '/costs?' + new URLSearchParams({githubAnomaly:'1',githubConnection:primary,githubDate:openedDay,
      githubProduct:actionsProduct}) + '#github-cost-anomaly-title';
    assert.ok(row.includes(evidence.replaceAll('&','&amp;')));
    assert.match(await page(evidence),/id="github-cost-anomaly-title"/);
    const overview = await page('/');
    assert.ok(overview.includes('data-attention-id="anomaly:' + productIncident + '"'));
    assert.ok(!overview.includes('data-attention-id="anomaly:' + earlierIncident + '"'));
    const filtered = '/?' + new URLSearchParams({provider:'github',connection:primary,section:'billing',currency:'USD'});
    const attentionMarker = 'data-attention-id="anomaly:' + productIncident + '"';
    assert.ok((await page(filtered)).includes(attentionMarker));

    await DB.prepare('UPDATE connections SET generation=1 WHERE id=?').bind(primary).run();
    for (const path of ['/',filtered]) assert.ok(!(await page(path)).includes(attentionMarker));

    const unpublished = new Date(Date.parse(at)-1).toISOString();
    await DB.prepare('UPDATE connections SET generation=0,last_collected_at=? WHERE id=?').bind(unpublished,primary).run();
    for (const path of ['/',filtered]) assert.ok(!(await page(path)).includes(attentionMarker));
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
