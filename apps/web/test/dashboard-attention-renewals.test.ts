import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { linkContractCharge, listEligibleCharges } from '../src/lib/server/contracts.ts';
import { loadScopedAttentionRenewals } from '../src/lib/server/dashboard-attention-renewals.ts';

const now = new Date('2026-01-28T23:59:00Z');
const observedAt = '2026-01-27T00:00:00.000Z';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  sqlite.limits.exprDepth = 100;
  let afterRead: (() => void) | undefined;
  function prepare(sql: string, args: SQLInputValue[] = []) {
    const statement = sqlite.prepare(sql);
    return {
      bind: (...values: SQLInputValue[]) => prepare(sql,values),
      all: () => {
        const results = statement.all(...args);
        const callback = afterRead;
        afterRead = undefined;
        callback?.();
        return {results};
      },
      first: () => statement.get(...args) ?? null,
      run: () => ({meta:statement.run(...args)})
    };
  }
  const db = {prepare} as unknown as D1Database;
  const connect = (id: string, providerId: string, status = 'connected') => sqlite.prepare(`INSERT INTO connections
    (id,provider_id,label,status,created_at,due_at) VALUES (?,?,?,?,?,0)`).run(id,providerId,id,status,observedAt);
  sqlite.exec("INSERT INTO projects(id,name) VALUES ('p','Project'),('other','Other')");
  function contract(id: string, firstRenewal: string, options: {
    connection?: string; project?: string; currency?: string; tax?: string; taxAmount?: string; end?: string; archived?: boolean;
  } = {}) {
    const {connection,project = 'p',currency = 'USD',tax = 'included',taxAmount,end,archived} = options;
    sqlite.prepare(`INSERT INTO fixed_contracts(id,name,billing_mode,connection_id,project_id,cadence,starts_on,
      ends_on,first_renewal_on,amount,currency,tax_treatment,tax_amount,archived_at,url)
      VALUES (?,?,?,?,?,'monthly','2025-09-01',?,?,'20.123456789',?,?,?,?,'https://private.example/signed')`)
      .run(id,id,connection ? 'connection' : 'manual',connection ?? null,project,end ?? null,firstRenewal,currency,tax,
        taxAmount ?? null,archived ? observedAt : null);
  }
  const load = (options: Partial<Parameters<typeof loadScopedAttentionRenewals>[1]> = {}) =>
    loadScopedAttentionRenewals(db,{now,limit:8,...options});
  return {sqlite,db,connect,contract,load,onNextRead(callback: () => void) { afterRead = callback; },
    [Symbol.dispose]: () => sqlite.close()};
}

test('renewals use stored contract scope and intersect inclusive dates with the UTC seven-day horizon',async () => {
  using f = fixture();
  f.connect('selected','digitalocean','paused');
  f.connect('other-payer','digitalocean');
  f.connect('different-provider','anthropic');
  f.connect('sample','fixture');
  f.contract('manual-today','2025-10-28',{tax:'unknown'});
  f.contract('month-end','2025-10-31',{connection:'selected',tax:'excluded',taxAmount:'1.25'});
  f.contract('last-day','2025-10-04',{connection:'selected'});
  f.contract('too-late','2025-10-05',{connection:'selected'});
  f.contract('too-early','2025-10-27',{connection:'selected'});
  f.contract('ended','2025-10-04',{connection:'selected',end:'2026-02-04'});
  f.contract('archived','2025-10-02',{connection:'selected',archived:true});
  f.contract('other-project','2025-10-02',{connection:'selected',project:'other'});
  f.contract('other-currency','2025-10-02',{connection:'selected',currency:'EUR'});
  f.contract('other-payer','2025-10-02',{connection:'other-payer'});
  f.contract('different-provider','2025-10-02',{connection:'different-provider'});
  f.contract('fixture','2025-10-02',{connection:'sample'});

  const project = await f.load({projectId:'p',currency:'USD',to:'2026-01-28'});
  assert.deepEqual(project,{items:[{id:'renewal:manual-today',category:'renewal',severity:'warning',label:'manual-today',
    providerId:null,href:'/costs/contracts/manual-today',at:'2026-01-28',atKind:'date'}],more:false,unavailable:false});
  const scoped = await f.load({projectId:'p',providerId:'digitalocean',connectionId:'selected',currency:'USD',
    from:'2026-01-31',to:'2026-02-04'});
  assert.deepEqual(scoped.items.map(({id,at,providerId}) => [id,at,providerId]),[
    ['renewal:month-end','2026-01-31','digitalocean'],['renewal:last-day','2026-02-04','digitalocean']
  ]);
  assert.deepEqual(scoped.items[0]?.amount,{value:'21.373456789',currency:'USD',unit:'money'});
  assert.doesNotMatch(JSON.stringify(scoped),/private\.example/);
  assert.deepEqual((await f.load({projectId:'p',providerId:'digitalocean',currency:'USD'})).items.map(row => row.id),[
    'renewal:month-end','renewal:other-payer','renewal:last-day'
  ]);
  assert.deepEqual((await f.load({projectId:'p',currency:'USD'})).items.map(row => row.id),[
    'renewal:manual-today','renewal:month-end','renewal:different-provider','renewal:other-payer','renewal:last-day'
  ]);
});

test('a verified paid occurrence yields to the next unpaid candidate and a corrected charge makes it actionable',async () => {
  using f = fixture();
  f.connect('payer','digitalocean');
  f.contract('paid','2025-10-01',{connection:'payer'});
  f.contract('later','2025-10-02',{connection:'payer'});
  f.sqlite.exec(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,
    billed_cost,metric_id,grain,scope,completeness,observed_at,charge_period_start,charge_period_end,billing_account_key)
    VALUES ('payer','invoice','digitalocean/1','provider_api','private evidence','USD','20.123456789','digitalocean.fee','billing_cycle',
      'account','complete','${observedAt}','2026-02-01T00:00:00.000Z','2026-02-02T00:00:00.000Z','payer account')`);
  const [charge] = await listEligibleCharges(f.db,'paid','2026-02-01');
  assert.ok(charge);
  assert.equal(await linkContractCharge(f.db,'paid',1,'2026-02-01','invoice',charge.evidence),true);

  const options = {projectId:'p',connectionId:'payer',currency:'USD',limit:1};
  const first = await f.load(options);
  assert.deepEqual(first.items.map(row => row.id),['renewal:later']);
  assert.equal(first.more,false);
  f.sqlite.exec("UPDATE cost_records SET billed_cost='20.00' WHERE source_record_key='invoice'");
  const corrected = await f.load(options);
  assert.deepEqual(corrected.items.map(row => row.id),['renewal:paid']);
  assert.equal(corrected.more,true);

  f.onNextRead(() => f.sqlite.exec("UPDATE cost_records SET billed_cost='20.123456789' WHERE source_record_key='invoice'"));
  const restored = await f.load(options);
  assert.deepEqual(restored.items.map(row => row.id),['renewal:later']);
  assert.equal(restored.more,false);
});

test('schedule and scope changes between reads cannot leave a stale renewal in the response',async () => {
  using f = fixture();
  f.contract('moved','2025-10-30');
  f.contract('rescheduled','2025-10-30');
  f.contract('same-schedule','2025-10-30');
  f.onNextRead(() => f.sqlite.exec(`UPDATE fixed_contracts SET project_id='other' WHERE id='moved';
    UPDATE fixed_contracts SET first_renewal_on='2025-10-31' WHERE id='rescheduled';
    UPDATE fixed_contracts SET amount='25' WHERE id='same-schedule';`));
  const result = await f.load({projectId:'p'});
  assert.deepEqual(result.items.map(({id,amount}) => [id,amount?.value]),[['renewal:same-schedule','25']]);
  assert.equal(result.more,false);
});

test('only matching active schedules can exhaust coverage, and a disjoint horizon requires no reads',async () => {
  using f = fixture();
  for (let i = 0; i < 251; i++) f.contract(`a-${i}`,'2025-10-04',{project:'other'});
  f.contract('z-relevant','2025-10-04');
  const known = await f.load({projectId:'p'});
  assert.deepEqual(known.items.map(row => row.id),['renewal:z-relevant']);
  assert.equal(known.more,false);
  assert.equal(known.unavailable,false);
  assert.deepEqual(await f.load({projectId:'other'}),{items:[],more:false,unavailable:true});

  const noReads = {prepare: () => assert.fail('disjoint horizon should not read D1')} as unknown as D1Database;
  assert.deepEqual(await loadScopedAttentionRenewals(noReads,{now,limit:8,from:'2026-02-05'}),
    {items:[],more:false,unavailable:false});
});
