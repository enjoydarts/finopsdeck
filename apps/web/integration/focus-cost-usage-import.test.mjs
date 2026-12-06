import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { digestToken } from '../../../packages/core/src/security.ts';

const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json',import.meta.url));
const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
const archive = '/costs/imports/focus/cost-usage';
const invoice = '/costs/imports/focus';
const random = () => randomBytes(32).toString('base64url');
const baseRow = {
  BillingAccountId:'scope-fixture',BillingAccountName:'Synthetic engineering',InvoiceIssuerName:'Synthetic FOCUS Issuer',
  BillingCurrency:'USD',BillingPeriodStart:'2026-11-01T00:00:00Z',BillingPeriodEnd:'2026-12-01T00:00:00Z',
  ChargePeriodStart:'2026-10-30T00:00:00Z',ChargePeriodEnd:'2026-10-31T00:00:00Z',
  ChargeCategory:'Usage',ChargeClass:'Correction',ChargeDescription:'Synthetic compute',
  BilledCost:'9007199254740993.01',EffectiveCost:'3.125',ListCost:'12',ContractedCost:'6',
  HostProviderName:'Synthetic host',ServiceName:'VM',ServiceCategory:'Compute',ServiceProviderName:'Synthetic A, B',
  SkuId:'compute',SkuPriceId:'compute-rate',PricingQuantity:'1',PricingUnit:'Hours',x_Source:'明細, "quoted"\r\nprivate marker'
};
const correction = {...baseRow,BilledCost:'-1E-3',EffectiveCost:'-1',ListCost:'-2',ContractedCost:'-0.5'};
const zero = {...baseRow,BillingCurrency:'JPY',BilledCost:'-0E2',EffectiveCost:'0',ListCost:'0',ContractedCost:'0'};
const invoiceRow = {
  BilledCost:'12.00000075',BillingAccountId:baseRow.BillingAccountId,BillingCurrency:'USD',
  BillingPeriodStart:baseRow.BillingPeriodStart,BillingPeriodEnd:baseRow.BillingPeriodEnd,ChargeCategory:'Adjustment',
  InvoiceDetailCreated:'2026-12-01T01:00:00Z',InvoiceDetailDescription:'Invoice-only label',InvoiceDetailGrain:'{}',
  InvoiceDetailId:'line-1',InvoiceDetailLastUpdated:'2026-12-01T01:00:00Z',InvoiceId:'FOCUS-FIXTURE',
  InvoiceIssueDate:'2026-12-01T00:00:00Z',InvoiceIssuerName:baseRow.InvoiceIssuerName,InvoiceIssueStatus:'Issued',
  PaymentDueDate:'2026-12-31T00:00:00Z',PaymentTerms:'Net 30',ReferenceInvoiceId:'FOCUS-EARLIER'
};

function csv(rows, {columns=Object.keys(rows[0]),newline='\r\n',bom=true}={}) {
  const cell = value => /[,"\r\n]/.test(value) ? '"'+value.replaceAll('"','""')+'"' : value;
  return (bom ? '\uFEFF' : '')+[columns,...rows.map(row=>columns.map(column=>row[column]))]
    .map(record=>record.map(cell).join(',')).join(newline)+newline;
}

function upload(content,deliveredAt,applicability={}) {
  const form = new FormData();
  form.set('file',new File([content],'synthetic-focus.csv',{type:'text/csv'}));
  form.set('deliveredAt',deliveredAt);
  form.set('complete','on');
  for (const [name,value] of Object.entries(applicability)) form.set('applicability.'+name,value);
  return form;
}

test('FOCUS 1.3 Cost and Usage archive through the authenticated Worker', {timeout:60_000},async () => {
  const config = JSON.parse(await readFile(built,'utf8'));
  const root = await mkdtemp(join(tmpdir(),'finopsdeck-focus-cost-usage-'));
  const bundle = join(root,'worker');
  const configPath = join(root,'wrangler.json');
  const setupToken = random();
  await cp(dirname(built),bundle,{recursive:true,filter:path=>!basename(path).startsWith('.dev.vars')});
  const entry = basename(config.main);
  config.main = join(bundle,'local-only.mjs');
  config.assets.directory = resolve(dirname(built),config.assets.directory);
  await writeFile(config.main,`export {default} from ${JSON.stringify('./'+entry)};\n`+
    'globalThis.fetch = async () => { throw new Error("External fetch in synthetic archive test"); };\n');
  await writeFile(configPath,JSON.stringify(config));
  const server = createTestHarness({root,workers:[{configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:random()}}]});
  try {
    const origin = (await server.listen()).url.origin;
    const {DB} = await server.getWorker().getEnv();
    for (const name of (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(name,migrations),'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement=>DB.prepare(statement)));
    }
    const setup = await server.fetch(origin+'/setup',{method:'POST',redirect:'manual',headers:{origin,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:random(),locale:'en',timeZone:'UTC',displayCurrency:'USD'})});
    assert.equal(setup.status,303);
    const cookie = setup.headers.getSetCookie().map(line=>line.split(';',1)[0]).join('; ');
    assert.match(cookie,/finopsdeck_session=/);
    async function request(path,{session=cookie,form,requestOrigin=origin}={}) {
      const headers = {accept:'text/html',cookie:session};
      let body;
      if (form) {
        headers.origin = requestOrigin;
        if (form instanceof FormData) {
          const encoded = new Response(form);
          headers['content-type'] = encoded.headers.get('content-type');
          body = await encoded.arrayBuffer();
        } else body = new URLSearchParams(form);
      }
      return server.fetch(origin+path,{redirect:'manual',method:form ? 'POST' : 'GET',headers,body});
    }
    const page = await request(archive);
    assert.equal(page.status,200,'The authenticated Cost and Usage archive is reachable');
    assert.match(await (await request('/costs/imports')).text(),/href="\/costs\/imports\/focus\/cost-usage"/);

    const viewerToken = random();
    const viewer = 'finopsdeck_session='+viewerToken;
    const now = new Date();
    await DB.batch([
      DB.prepare(`INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at)
        VALUES ('focus-archive-viewer','viewer','active','en','UTC','USD',?)`).bind(now.toISOString()),
      DB.prepare(`INSERT INTO workspace_member_sessions(token_hash,member_id,expires_at)
        VALUES (?,'focus-archive-viewer',?)`).bind(await digestToken(viewerToken),now.getTime()+60*60_000)
    ]);
    const deliveredAt = new Date(now.getTime()-120_000).toISOString();
    const nextDelivery = new Date(now.getTime()-60_000).toISOString();
    const original = csv([baseRow,correction,correction,zero]);
    const applicability = {ACCOUNT_NAMING_SUPPORTED:'yes',TAGGING_SUPPORTED:'no',COMMITMENT_DISCOUNT_SUPPORTED:'unknown'};
    const post = (path,action,form,options) => request(path+'?/'+action,{form,...options});
    const preview = (content,at=deliveredAt,options) => post(archive,'preview',upload(content,at,applicability),options);
    const confirmation = (path,preview,options) => post(path,'confirm',{preview},options);
    const batchUrl = (path,id) => path+'?batch='+id;
    const sourceUrl = (path,id) => path+'/'+id+'/export';
    const count = table => DB.prepare(`SELECT count(*) AS n FROM ${table}`).first('n');

    assert.equal((await request(archive,{session:''})).status,303);
    assert.equal((await request(archive,{session:viewer})).status,200);
    assert.equal((await preview(original,deliveredAt,{session:''})).status,303);
    assert.equal((await preview(original,deliveredAt,{session:viewer})).status,403);
    assert.equal((await preview(original,deliveredAt,{requestOrigin:'https://unrelated.example'})).status,403);
    const badRow = await preview(csv([baseRow,{...baseRow,ListCost:''}]));
    assert.equal(badRow.status,422);
    const malformedHtml = await badRow.text();
    const issues = malformedHtml.match(/<ul\b[^>]*data-focus-cost-usage-issues[^>]*>[\s\S]*?<\/ul>/)?.[0];
    assert.ok(issues,'The validation page identifies the invalid field and physical row');
    assert.match(issues,/Row 4[\s\S]*<code\b[^>]*>ListCost<\/code>/);
    assert.equal((await preview(Buffer.from([0xc3,0x28]))).status,422);
    assert.equal((await preview('x'.repeat(128*1024+1))).status,413);
    assert.equal(await count('focus_cost_usage_batches'),0);
    assert.equal(await count('focus_cost_usage_scopes'),0);

    const tokenFrom = async response => {
      const html = await response.text();
      assert.equal(response.status,200,html.match(/<main[^>]*>[\s\S]*?<\/main>/)?.[0].slice(0,2500));
      const token = html.match(/name="preview"[^>]*value="([A-Za-z0-9_.-]+)"/)?.[1];
      assert.ok(token,'Preview returns a token for the confirmation form');
      return {html,token};
    };
    const idFrom = (response,path) => {
      assert.equal(response.status,303);
      const url = new URL(response.headers.get('location'),origin);
      assert.equal(url.pathname,path);
      if (path===archive) assert.equal(url.hash,'#focus-cost-usage-batch');
      const id = url.searchParams.get('batch');
      assert.match(id,/^[a-f0-9-]{36}$/);
      return id;
    };
    const download = async (path,id,content,extension) => {
      const response = await request(sourceUrl(path,id)+(path===invoice ? '?format='+extension : ''));
      assert.equal(response.status,200);
      assert.equal(response.headers.get('content-type'), extension==='csv' ? 'text/csv; charset=utf-8' : 'text/plain; charset=utf-8');
      assert.match(response.headers.get('content-disposition'),new RegExp(`^attachment;.*\\.${extension}"$`));
      assert.match(response.headers.get('cache-control'),/private.*no-store/);
      assert.equal(response.headers.get('x-content-type-options'),'nosniff');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()),Buffer.from(content));
    };
    const assertReport = html => {
      const totals = html.match(/<table\b[^>]*data-focus-cost-usage-totals[^>]*>[\s\S]*?<\/table>/)?.[0];
      assert.ok(totals,'The report renders a currency totals table');
      assert.deepEqual([...totals.matchAll(/<th[^>]*title="([^"]+)"/g)].map(match=>match[1]),
        ['BilledCost','EffectiveCost','ListCost','ContractedCost']);
      assert.deepEqual([...totals.matchAll(/<th\b[^>]*scope="row"[^>]*>([^<]+)<\/th>([\s\S]*?)<\/tr>/g)]
        .map(([,currency,columns])=>[currency,...[...columns.matchAll(/<td\b[^>]*>([^<]+)<\/td>/g)].map(match=>match[1])]),[
        ['JPY','0','0','0','0'],['USD','9007199254740993.008','1.125','8','5.0']
      ]);
      assert.match(html,/<dt\b[^>]*>Detail rows<\/dt>\s*<dd\b[^>]*>4<\/dd>/);
      const validation = html.match(/<details\b[^>]*class="validation(?:\s[^"]*)?"[^>]*>[\s\S]*?<\/details>/)?.[0];
      assert.ok(validation,'The report exposes the saved validation scope');
      for (const [label,capability] of [['Yes','ACCOUNT_NAMING_SUPPORTED'],['No','TAGGING_SUPPORTED'],
        ['Unknown','COMMITMENT_DISCOUNT_SUPPORTED']]) {
        const group = validation.match(new RegExp(`<dt\\b[^>]*>${label}</dt>\\s*<dd\\b[^>]*>([\\s\\S]*?)</dd>`))?.[1];
        assert.match(group ?? '',new RegExp(`<code\\b[^>]*>${capability}</code>`),`${label} includes ${capability}`);
      }
    };
    const draft = await tokenFrom(await preview(original));
    assert.match(draft.html,/id="focus-cost-usage-preview"/);
    assertReport(draft.html);
    assert.equal(await count('focus_cost_usage_batches'),0);
    assert.equal(await count('focus_cost_usage_scopes'),0);
    assert.equal((await confirmation(archive,draft.token,{session:''})).status,303);
    assert.equal((await confirmation(archive,draft.token,{session:viewer})).status,403);
    assert.equal((await confirmation(archive,draft.token,{requestOrigin:'https://unrelated.example'})).status,403);
    const first = idFrom(await confirmation(archive,draft.token),archive);
    assert.equal(idFrom(await confirmation(archive,draft.token),archive),first);
    assert.equal(await count('focus_cost_usage_batches'),1);
    assert.equal(await count('focus_invoice_batches'),0);

    const detail = await request(batchUrl(archive,first),{session:viewer});
    assert.equal(detail.status,200);
    const detailHtml = await detail.text();
    assert.match(detailHtml,/id="focus-cost-usage-batch"/);
    assert.match(detailHtml,/id="focus-cost-usage-history"/);
    assertReport(detailHtml);
    assert.doesNotMatch(detailHtml,/private marker|action="\?\/(preview|undo)"/);
    assert.ok(!detailHtml.includes(sourceUrl(archive,first)));
    assert.equal((await request(batchUrl(archive,first),{session:''})).status,303);
    assert.equal((await request(sourceUrl(archive,first),{session:''})).status,303);
    assert.equal((await request(sourceUrl(archive,first),{session:viewer})).status,403);
    assert.equal((await post(archive,'undo',{batchId:first},{session:''})).status,303);
    assert.equal((await post(archive,'undo',{batchId:first},{session:viewer})).status,403);
    assert.equal((await post(archive,'undo',{batchId:first},{requestOrigin:'https://unrelated.example'})).status,403);
    const stored = await DB.prepare('SELECT row_count,column_count,report FROM focus_cost_usage_batches WHERE id=?').bind(first).first();
    assert.equal(stored.row_count,4);
    assert.equal(stored.column_count,Object.keys(baseRow).length);
    const report = JSON.parse(stored.report);
    assert.deepEqual(report.totals,[
      {currency:'JPY',BilledCost:'0',EffectiveCost:'0',ListCost:'0',ContractedCost:'0'},
      {currency:'USD',BilledCost:'9007199254740993.008',EffectiveCost:'1.125',ListCost:'8',ContractedCost:'5.0'}
    ]);
    assert.deepEqual(report.validation.applicability.applicable,['ACCOUNT_NAMING_SUPPORTED']);
    assert.deepEqual(report.validation.applicability.notApplicable,['TAGGING_SUPPORTED']);
    assert.ok(report.validation.applicability.unknown.includes('COMMITMENT_DISCOUNT_SUPPORTED'));
    await download(archive,first,original,'csv');

    const equivalent = csv([zero,{...correction,BilledCost:'-0.001'},correction,baseRow],{
      columns:Object.keys(baseRow).toReversed(),newline:'\n',bom:false
    });
    const sameDelivery = await preview(equivalent);
    assert.equal(sameDelivery.status,409);
    assert.match(await sameDelivery.text(),/This delivery is already in the archive\./);
    assert.equal(await count('focus_cost_usage_batches'),1);
    const unsafeOriginal = csv([{...baseRow,x_Source:'=2+2'}]);
    const revised = await tokenFrom(await preview(unsafeOriginal,nextDelivery));
    const second = idFrom(await confirmation(archive,revised.token),archive);
    assert.notEqual(second,first);
    assert.equal((await request(sourceUrl(archive,first))).status,404);
    await download(archive,second,unsafeOriginal,'txt');
    assert.equal((await post(archive,'undo',{batchId:second})).status,303);
    assert.equal((await request(sourceUrl(archive,second))).status,404);
    assert.equal((await confirmation(archive,revised.token)).status,409);
    assert.equal((await preview(unsafeOriginal,nextDelivery)).status,409);
    const erased = await DB.prepare('SELECT source_csv,report FROM focus_cost_usage_batches WHERE id=?').bind(second).first();
    assert.deepEqual(erased,{source_csv:null,report:null});
    await download(archive,first,original,'csv');

    const invoiceCsv = csv([invoiceRow]);
    assert.equal((await post(archive,'preview',upload(invoiceCsv,deliveredAt))).status,422);
    assert.equal((await post(invoice,'preview',upload(original,deliveredAt))).status,422);
    const invoiceDraft = await tokenFrom(await post(invoice,'preview',upload(invoiceCsv,deliveredAt)));
    const invoiceId = idFrom(await confirmation(invoice,invoiceDraft.token),invoice);
    await download(invoice,invoiceId,invoiceCsv,'csv');
    assert.equal((await request(sourceUrl(archive,invoiceId))).status,404);
    assert.equal((await request(sourceUrl(invoice,first)+'?format=csv')).status,404);
    assert.equal(await count('focus_invoice_batches'),1);
    assert.equal(await count('focus_cost_usage_batches'),2);
    await download(archive,first,original,'csv');
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
