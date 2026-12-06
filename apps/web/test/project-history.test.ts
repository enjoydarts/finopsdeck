import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { loadProjectHistory, queryProjectCosts } from '../src/lib/server/project-history.ts';

const migration = (name: string) => readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql', import.meta.url), 'utf8');
const historyMigration = '0008_project_allocation_history';

function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(migration('0001_initial'));
  db.exec(migration('0003_projects'));
  db.exec(migration('0013_collection_inventory'));
  db.exec(migration('0014_collection_history'));
  db.exec(migration('0015_cost_records'));
  db.exec(migration('0037_reported_cost_dates'));
  db.exec(migration('0083_openrouter_activity_receipts'));
  db.exec(migration('0158_posthog_void_invoices'));
  db.exec(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at) VALUES
    ('a', 'digitalocean', 'A', 'connected', '2025-01-01T00:00:00.000Z', 0),
    ('b', 'digitalocean', 'B', 'connected', '2025-01-01T00:00:00.000Z', 0),
    ('demo', 'fixture', 'Demo', 'connected', '2025-01-01T00:00:00.000Z', 0);
    INSERT INTO projects VALUES ('p', 'Build'), ('q', 'Run');`);
  return db;
}

function adapter(db: DatabaseSync) {
  return {
    prepare(sql: string) {
      return { bind(...params: (string | number)[]) {
        return { all: async () => ({ results: db.prepare(sql).all(...params) }) };
      } };
    }
  } as unknown as D1Database;
}

function history(db: DatabaseSync, query = 'from=2026-02-01&to=2026-02-28') {
  return loadProjectHistory(adapter(db), new URLSearchParams(query), new Date('2026-02-28T00:00:00Z'));
}

test('project attribution uses canonical reported spending instead of overlapping detail or funding records', async () => {
  using db = database();
  db.exec(migration(historyMigration));
  db.exec(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at) VALUES
    ('gh','github','GitHub','connected','2026-02-01',0),('or','openrouter','OpenRouter','connected','2026-02-01',0),
    ('f','fastly','Fastly','connected','2026-02-01',0),('l','linode','Linode','connected','2026-02-01',0),
    ('v','vultr','Vultr','connected','2026-02-01',0);`);
  const start = '2026-02-03T00:00:00.000Z';
  const end = '2026-02-04T00:00:00.000Z';
  const observed = '2026-02-05T05:00:00.000Z';
  const insert = db.prepare(`INSERT INTO observations(connection_id,resource_id,metric_id,kind,value,unit,currency,
    source,quality,coverage,completeness,observed_at,period_start,period_end,provider_updated_at)
    VALUES (?,?,?,'cost',?,'money','USD','api','actual','account',?,?,?,?,?)`);
  insert.run('gh','organization/test','github.daily_metered_cost','4','complete',observed,start,end,null);
  insert.run('gh','organization/test','github.daily_ai_credit_cost','2','complete',observed,start,end,null);
  insert.run('gh','sku/linux','github.daily_net_cost','4','complete',observed,start,end,null);
  insert.run('a','invoice/funding','digitalocean.invoice_total','99','complete',observed,start,end,null);
  insert.run('a','account','digitalocean.month_to_date_usage','22','complete',observed,'2026-02-01T00:00:00.000Z','2026-03-01T00:00:00.000Z',start);
  insert.run('or','account','openrouter.daily_inference_cost','6','unknown',observed,start,end,null);
  insert.run('f','invoice/3','fastly.invoiced_amount','120','complete',observed,start,end,null);
  insert.run('l','invoice/4','linode.invoice_total','130','complete',observed,null,null,null);
  insert.run('v','invoice/5','vultr.invoice_total','140','complete',observed,null,null,null);
  const {costs} = await history(db);
  assert.deepEqual(costs.map(({point})=>[point.metricId,point.value]),[
    ['digitalocean.month_to_date_usage','22'],['github.daily_metered_cost','4']
  ]);
});

test('project attribution withholds a Qdrant month when distinct connections may describe the same charges', async () => {
  using db = database();
  db.exec(migration(historyMigration));
  db.exec(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at) VALUES
    ('qa','qdrant','Account A','connected','2026-01-01',0),('qb','qdrant','Account B','connected','2026-01-01',0);
    INSERT INTO project_allocation_history (connection_id,project_id,project_name,weight_bps,effective_from,effective_until) VALUES
    ('qa','p','Build',10000,'2026-02-01T00:00:00.000Z',NULL),('qb','p','Build',10000,'2026-02-01T00:00:00.000Z',NULL);`);
  const put = db.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,
    source,quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES (?,'account','qdrant.monthly_metered_cost','cost','5','money',?,'api','actual','account','complete',?,?,?)`);
  put.run('qa','USD','2026-02-20T12:00:00.000Z','2026-02-01T00:00:00.000Z','2026-03-01T00:00:00.000Z');
  put.run('qb','EUR','2026-02-20T12:00:00.000Z','2026-01-01T00:00:00.000Z','2026-02-01T00:00:00.000Z');
  const window = {from:'2026-02-01T00:00:00.000Z',to:'2026-03-01T00:00:00.000Z'};
  assert.deepEqual((await queryProjectCosts(adapter(db),'p',window,{offset:0,limit:10})).map(({amount}) => amount),['5']);
  put.run('qb','EUR','2026-02-21T12:00:00.000Z','2026-02-01T00:00:00.000Z','2026-03-01T00:00:00.000Z');
  assert.deepEqual(await queryProjectCosts(adapter(db),'p',window,{offset:0,limit:10}),[]);
});

test('GitHub personal account duplicates are withheld from project attribution without hiding other payers', async () => {
  using db = database();
  db.exec(migration(historyMigration));
  const add = db.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES (?,'github',?,'connected','2026-02-02',0)`);
  const allocation = db.prepare(`INSERT INTO project_allocation_history
    (connection_id,project_id,project_name,weight_bps,effective_from,effective_until)
    VALUES (?,'p','Build',10000,'2026-02-01T00:00:00.000Z',NULL)`);
  const points = db.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,
    source,quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES (?,?,'github.daily_metered_cost','cost','5','money','USD','api','actual','account','complete',
      '2026-02-07T00:00:00.000Z','2026-02-05T00:00:00.000Z','2026-02-06T00:00:00.000Z')`);
  for (const [id,account] of [['a-person','user/55'],['b-person','user/55'],['c-person','user/99'],['d-org','organization/55']] as const) {
    add.run(id,id);
    allocation.run(id);
    points.run(id,account);
  }
  const window = {from:'2026-02-01T00:00:00.000Z',to:'2026-03-01T00:00:00.000Z'};
  assert.deepEqual((await queryProjectCosts(adapter(db),'p',window,{offset:0,limit:10})).map(({point}) => point.connectionId),['c-person','d-org']);
  db.exec(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    VALUES ('b-person','absent','github/personal-absence','provider_api',
      'https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-a-user',
      lower(hex(zeroblob(32))),'USD','2026-02-05T00:00:00.000Z','2026-02-06T00:00:00.000Z','user/55',
      'github.daily_metered_cost','daily','account','unknown','2026-02-08T00:00:00.000Z');
    UPDATE observations SET observed_at='2026-02-09T00:00:00.000Z',value='0' WHERE connection_id='a-person'`);
  const restored = await queryProjectCosts(adapter(db),'p',window,{offset:0,limit:10});
  assert.deepEqual(restored.map(({point}) => [point.connectionId,point.value]).sort(),
    [['a-person','0'],['c-person','5'],['d-org','5']]);
});

test('Vercel project allocations require self-billed team evidence and withhold duplicate team days', async () => {
  using db = database();
  db.exec(migration(historyMigration));
  const add = db.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES (?,'vercel',?,'connected','2026-02-01',0)`);
  const allocate = db.prepare(`INSERT INTO project_allocation_history
    (connection_id,project_id,project_name,weight_bps,effective_from) VALUES (?,'p','Build',10000,'2026-02-01')`);
  const start = '2026-02-05T08:00:00.000Z', end = '2026-02-06T08:00:00.000Z', observed = '2026-02-07T00:00:00.000Z';
  const metric = 'vercel.daily_billed_cost';
  const point = db.prepare(`INSERT INTO observations(connection_id,resource_id,metric_id,kind,value,unit,currency,
    source,quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES (?,?,?,'cost','5','money','USD','api','actual','account','complete',?,?,?)`);
  const ledger = db.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,focus_input_version,source_type,source_ref,
    billing_account_key,billing_currency,billed_cost,charge_period_start,charge_period_end,metric_id,scope,grain,completeness,observed_at)
    VALUES (?,?,'vercel/2','1.3','native_focus','https://vercel.com/docs/rest-api/billing/list-focus-billing-charges',
    ?,'USD','5',?,?,?,'account','daily','complete',?)`);
  for (const [id,resource] of [['first','team/team_1'],['duplicate','team/team_1'],['separate','team/team_2'],
    ['organization','organization/org_1'],['unverified','team/team_3']] as const) {
    add.run(id,id); allocate.run(id); point.run(id,resource,metric,observed,start,end);
    if (id !== 'unverified') ledger.run(id,JSON.stringify([metric,resource,'USD',start,end]),
      await accountKey('vercel',resource.startsWith('team/') ? resource : resource.split('/')[1]!),start,end,metric,observed);
  }
  const window = {from:'2026-02-01T00:00:00.000Z',to:'2026-03-01T00:00:00.000Z'};
  const list = async (connectionId?:string) => (await queryProjectCosts(adapter(db),'p',window,{offset:0,limit:10,connectionId}))
    .map(({point}) => point.connectionId).sort();
  assert.deepEqual(await list(),['organization','separate']);
  assert.deepEqual(await list('first'),[]);
  db.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
    billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    SELECT 'unverified','marker','vercel/team-payer-change','provider_api',source_ref,billing_account_key,billing_currency,
      charge_period_start,charge_period_end,'team/team_1',metric_id,grain,scope,'unknown',observed_at
    FROM cost_records WHERE connection_id='first'`).run();
  const restored = '2026-02-08T00:00:00.000Z';
  point.run('first','team/team_1',metric,restored,start,end);
  db.prepare("UPDATE cost_records SET observed_at = ? WHERE connection_id = 'first'").run(restored);
  assert.deepEqual(await list(),['first','organization','separate']);

});

test('UpCloud history withholds unverified combined account scope while keeping a selected connection readable', async () => {
  using db = database();
  db.exec(migration(historyMigration));
  db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('ua','upcloud','UpCloud A','connected','2026-01-01',0),('ub','upcloud','UpCloud B','connected','2026-01-01',0);
    INSERT INTO project_allocation_history (connection_id,project_id,project_name,weight_bps,effective_from,effective_until) VALUES
    ('ua','p','Build',10000,'2026-02-01T00:00:00.000Z',NULL), ('ub','p','Build',10000,'2026-02-01T00:00:00.000Z',NULL);
    INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,
      source,quality,coverage,completeness,observed_at,period_start,period_end) SELECT id,'account','upcloud.monthly_usage_cost',
      'cost','5','money','EUR','api','actual','account','complete','2026-03-02T12:00:00.000Z',
      '2026-02-01T00:00:00.000Z','2026-03-01T00:00:00.000Z' FROM connections WHERE provider_id='upcloud';`);
  const window = {from:'2026-02-01T00:00:00.000Z',to:'2026-03-01T00:00:00.000Z'};
  assert.deepEqual(await queryProjectCosts(adapter(db),'p',window,{offset:0,limit:10}),[]);
  const selected = await queryProjectCosts(adapter(db),'p',window,{offset:0,limit:10,connectionId:'ua'});
  assert.deepEqual(selected.map(row=>[row.point.connectionId,row.amount]),[['ua','5']]);
});

test('Northflank project history selects the corrected native currency and withholds ambiguous combined scope', async () => {
  using db = database();
  db.exec(migration(historyMigration));
  db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('nf','northflank','Northflank','connected','2026-01-01',0);
    INSERT INTO project_allocation_history (connection_id,project_id,project_name,weight_bps,effective_from,effective_until) VALUES
    ('nf','p','Build',10000,'2026-02-01T00:00:00.000Z',NULL);`);
  const put = db.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,
    coverage,completeness,observed_at,period_start,period_end) VALUES ('nf','account','northflank.daily_cost','cost',?,
    'money',?,'api','actual','account','complete',?,'2026-02-09T00:00:00.000Z','2026-02-10T00:00:00.000Z')`);
  put.run('8','GBP','2026-02-10T01:00:00.000Z');
  put.run('0','USD','2026-02-10T02:00:00.000Z');
  const bounds = {from:'2026-02-01T00:00:00.000Z',to:'2026-03-01T00:00:00.000Z'};
  const page = {offset:0,limit:10};
  const costs = () => queryProjectCosts(adapter(db),'p',bounds,page);
  assert.deepEqual((await costs()).map(row => [row.currency,row.amount]),[['USD','0']]);
  db.exec("INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES ('another','northflank','Other','pending','2026-01-01',0)");
  assert.deepEqual(await costs(),[]);
  assert.deepEqual((await queryProjectCosts(adapter(db),'p',bounds,{...page,connectionId:'nf'})).map(row => [row.currency,row.amount]),[['USD','0']]);
});

test('project attribution keeps all currencies from the latest Scaleway snapshot and withholds duplicate organization reports', async () => {
  using db = database();
  db.exec(migration(historyMigration));
  db.exec(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at) VALUES
    ('sa','scaleway','Scaleway A','connected','2026-01-01',0),('sb','scaleway','Scaleway B','connected','2026-01-01',0);`);
  const put = db.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,
    source,quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES (?,?,'scaleway.current_month_consumption','cost','5','money',?,'api','actual','account','complete',?,
      '2026-02-01T00:00:00.000Z','2026-03-01T00:00:00.000Z')`);
  put.run('sa','organization/one','EUR','2026-02-19T12:00:00.000Z');
  put.run('sa','organization/one','USD','2026-02-20T12:00:00.000Z');
  put.run('sa','organization/one','CHF','2026-02-20T12:00:00.000Z');
  put.run('sb','organization/two','GBP','2026-02-21T12:00:00.000Z');
  const currencies = async () => (await history(db)).costs.map(({point}) => point.currency).sort();
  assert.deepEqual(await currencies(),['CHF','GBP','USD']);
  put.run('sb','organization/one','USD','2026-02-22T12:00:00.000Z');
  assert.deepEqual(await currencies(),['GBP']);
});

test('project attribution keeps a single revision when ordinary cost observations tie', async () => {
  using db = database();
  for (const name of [historyMigration,'0020_observation_period_identity']) db.exec(migration(name));
  const put = db.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,
    source,quality,coverage,completeness,observed_at,reported_date)
    VALUES ('a','account','charge','cost','6','money','USD','api','actual','account','complete','2026-02-20T12:00:00.000Z',?)`);
  put.run('2026-02-18');
  put.run('2026-02-19');
  assert.equal((await history(db)).costs.length,1);
});

test('project lookup filters before pagination and uses the weight in force at the observation cutoff', async () => {
  using db = database();
  db.exec(migration(historyMigration));
  db.exec(`INSERT INTO project_allocation_history (connection_id,project_id,project_name,weight_bps,effective_from,effective_until) VALUES
    ('a','p','Build',2500,'2026-02-01T00:00:00.000Z','2026-02-08T00:00:00.000Z'),
    ('a','p','New Build',5000,'2026-02-08T00:00:00.000Z',NULL),
    ('a','q','Run',2500,'2026-02-01T00:00:00.000Z',NULL),
    ('b','q','Run',2500,'2026-02-01T00:00:00.000Z',NULL)`);
  const insert = db.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,
    source,quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES (?,'account','charge','cost',?,'money','USD','api','actual','account','complete',?,?,?)`);
  const put = (id: string, value: string, start: string, end: string) =>
    insert.run(id, value, '2026-02-25T12:00:00.000Z', start + 'T00:00:00.000Z', end + 'T00:00:00.000Z');
  put('a', '-7.50', '2026-02-06', '2026-02-07');
  put('b', '15', '2026-02-19', '2026-02-20');

  db.exec("INSERT INTO collection_resources VALUES ('a','account','Build account','2026-02-25'), ('b','account','Other account','2026-02-25')");
  const window = { from: '2026-02-01T00:00:00.000Z', to: '2026-03-01T00:00:00.000Z' };
  const rows = await queryProjectCosts(adapter(db), 'p', window, { offset: 0, limit: 1 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].projectName, 'Build');
  assert.equal(rows[0].weightBps, 2500);
  assert.equal(rows[0].point.value, '-7.50');
  assert.equal(rows[0].point.resourceName, 'Build account');
  assert.equal(rows[0].amount, '-1.875');
  assert.equal(rows[0].currency, 'USD');
});

test('migration records legacy rules at migration time and keeps only the last same-instant edit active', () => {
  using db = database();
  db.exec("INSERT INTO project_allocations VALUES ('a','p',2500)");
  const before = new Date().toISOString();
  db.exec(migration(historyMigration));
  const first = db.prepare('SELECT * FROM project_allocation_history').get()!;
  assert.ok(String(first.effective_from) >= before);
  assert.equal(first.effective_until, null);
  db.exec(`INSERT INTO project_allocations VALUES ('a','p',3500), ('a','p',4500), ('a','p',4500)
    ON CONFLICT(connection_id,project_id) DO UPDATE SET weight_bps=excluded.weight_bps`);
  const records = db.prepare('SELECT * FROM project_allocation_history ORDER BY id').all();
  assert.deepEqual(records.map(r => r.weight_bps), [2500,3500,4500]);
  assert.equal(records[0].effective_until, records[1].effective_from);
  assert.equal(records[1].effective_from, records[1].effective_until);
  assert.equal(records[2].effective_from, records[1].effective_until);
  assert.equal(records[2].effective_until, null);
  assert.throws(() => db.exec("INSERT INTO project_allocations VALUES ('a','q',6000)"), /allocation_total_exceeded/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_allocation_history').get()!.n, 3);
  db.exec("DELETE FROM project_allocations WHERE connection_id='a' AND project_id='p'");
  assert.equal(db.prepare('SELECT count(*) AS n FROM project_allocation_history WHERE effective_until IS NULL').get()!.n, 0);
  db.exec("INSERT INTO project_allocations VALUES ('a','p',5000)");
  db.exec("DELETE FROM connections WHERE id='a'");
  assert.equal(db.prepare('SELECT count(*) AS n FROM project_allocation_history').get()!.n, 0);
});

test('historical attribution resolves period revisions, active snapshots and exact credits within each scope', async () => {
  using db = database();
  db.exec(migration(historyMigration));
  db.exec(`INSERT INTO project_allocation_history (connection_id,project_id,project_name,weight_bps,effective_from,effective_until) VALUES
    ('a','p','Build',2500,'2026-02-01T00:00:00.000Z','2026-02-06T00:00:00.000Z'),
    ('a','p','Build',5000,'2026-02-06T00:00:00.000Z',NULL)`);
  const put = db.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,
    source,quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES (?,?,?,'cost',?,'money',?,?,?,'account','complete',?,?,?)`);
  const daily = ['2026-02-05T00:00:00.000Z','2026-02-06T00:00:00.000Z'];
  const putDaily = (connection: string, resource: string, metric: string, currency: string, value: string, when: string,
    source = 'api', quality = 'actual') => put.run(connection,resource,metric,value,currency,source,quality,when,...daily);
  putDaily('a','account','charge','USD','100','2026-02-06T01:00:00.000Z');
  putDaily('a','account','charge','USD','-0.000000000000000008','2026-03-01T00:00:00.000Z');
  putDaily('a','account','charge','JPY','9','2026-02-06T01:00:00.000Z');
  putDaily('b','account','charge','USD','7','2026-02-06T01:00:00.000Z');
  putDaily('a','team','charge','USD','5','2026-02-06T01:00:00.000Z');
  putDaily('a','team','charge','USD','3','2026-02-07T01:00:00.000Z');
  db.exec(`UPDATE observations SET provider_updated_at = CASE value
    WHEN '5' THEN '2026-02-06T01:00:00.000Z' ELSE '2026-02-06T00:00:00.000Z' END WHERE resource_id='team'`);
  putDaily('a','account','tax','USD','1','2026-02-06T01:00:00.000Z');
  putDaily('demo','account','charge','USD','99','2026-02-06T01:00:00.000Z');
  putDaily('a','account','charge','USD','99','2026-03-02T00:00:00.000Z','fixture');
  putDaily('a','account','charge','USD','99','2026-03-03T00:00:00.000Z','api','estimated');
  for (const [date,amount] of [['04','20'],['07','60']]) {
    put.run('a','account','mtd',amount,'USD','api','actual','2026-02-' + date + 'T00:00:00.000Z',
      '2026-02-01T00:00:00.000Z','2026-03-01T00:00:00.000Z');
  }
  put.run('a','account','unknown','12','USD','api','actual','2026-02-07T00:00:00.000Z',null,null);
  put.run('a','account','old','5','USD','api','actual','2026-01-31T12:00:00.000Z',null,null);
  const report = await history(db);
  assert.equal(report.costs.length, 7);
  const credit = report.costs.find(r => r.point.value.startsWith('-'))!;
  assert.equal(credit.projects[0].amount, '-0.000000000000000002');
  assert.equal(credit.unallocated.amount, '-0.000000000000000006');
  assert.equal(credit.point.cutoff, '2026-02-05T23:59:59.999Z');
  assert.equal(report.costs.find(r => r.point.metricId === 'mtd')!.projects[0].amount,'30');
  assert.equal(report.costs.find(r => r.point.metricId === 'unknown')!.projects[0].amount,'6');
  assert.equal(report.costs.find(r => r.point.resourceId === 'team')!.point.value,'5');
  assert.equal(report.costs.find(r => r.point.currency === 'JPY')!.projects[0].amount,'2.25');
  assert.equal(report.costs.find(r => r.point.connectionId === 'b')!.unallocated.amount,'7');
  const older = await history(db,'from=2026-01-31&to=2026-01-31');
  assert.deepEqual(older.costs[0].projects, []);
  assert.equal(older.costs[0].unallocated.amount, '5');
});

test('closed weights and saved project names survive removal and reallocation', async () => {
  using db = database();
  db.exec(migration(historyMigration));
  db.exec("INSERT INTO project_allocations VALUES ('a','p',1000)");
  // Put the initial version and the source record in the past, then use the live removal path.
  db.exec(`UPDATE project_allocation_history SET effective_from='2000-01-01T00:00:00.000Z';
    INSERT INTO observations (connection_id, resource_id, metric_id, kind, value, unit, currency, source, quality,
      coverage, completeness, observed_at, period_start, period_end) VALUES ('a','account','fee','cost','20','money',
      'USD','api','actual','account','complete','2000-01-03T00:00:00.000Z','2000-01-01T00:00:00.000Z','2000-01-02T00:00:00.000Z');`);
  const range = 'from=2000-01-01&to=2000-01-01';
  const before = await history(db, range);
  db.exec(`DELETE FROM project_allocations WHERE connection_id='a' AND project_id='p';
    DELETE FROM projects WHERE id='p';
    INSERT INTO project_allocations VALUES ('a','q',5000);`);
  const after = await history(db, range);
  assert.deepEqual(after.costs, before.costs);
  assert.equal(after.costs[0].projects[0].projectName, 'Build');
  assert.equal(after.costs[0].projects[0].amount,'2');
  assert.equal(after.costs[0].unallocated.amount,'18');
});

test('range validation and pagination bound the D1 selection after filtering and deduplication', async () => {
  using db = database();
  db.exec(migration(historyMigration));
  assert.equal((await history(db)).costs.length, 0);
  for (const query of ['from=2026-02-30&to=2026-03-01','from=2025-01-01&to=2026-02-01','from=2026-02-02&to=2026-02-01']) {
    assert.equal((await history(db,query)).invalidRange, true);
  }
  const put = db.prepare(`INSERT INTO observations(connection_id,resource_id,metric_id,kind,value,unit,currency,
    source,quality,coverage,completeness,observed_at) VALUES ('a',?,'charge','cost','1','money','USD','api','actual','resource','complete',?)`);
  for (let i = 0; i < 51; i++) {
    put.run(String(i),'2026-02-10T00:00:00.000Z');
    put.run(String(i),'2026-02-11T00:00:00.000Z');
    put.run('outside-' + i,'2026-03-11T00:00:00.000Z');
  }
  const first = await history(db,'');
  const second = await history(db,'from=2026-02-01&to=2026-02-28&page=2');
  assert.equal(first.from,'2026-01-30');
  assert.equal(first.costs.length, 50);
  assert.equal(first.hasNext, true);
  assert.equal(second.hasNext, false);
  assert.equal(second.costs.length, 1);
  assert.equal(new Set([...first.costs,...second.costs].map(r => r.point.resourceId)).size, 51);
});

test('project allocation withholds a posted AI/ML charge when two connections report the same account day',async()=>{
  using db=database();
  db.exec(migration(historyMigration));
  db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('first','aimlapi','Primary','connected','2026-02-01T00:00:00Z',0),
    ('second','aimlapi','Second key','connected','2026-02-01T00:00:00Z',0)`);
  const start='2026-02-04T00:00:00.000Z',end='2026-02-05T00:00:00.000Z',receipt='2026-02-05T01:00:00.000Z';
  const metric='aimlapi.daily_reported_model_cost';
  function add(connectionId:string,account:string){
    db.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,
      coverage,completeness,observed_at,period_start,period_end) VALUES (?,'account',?,'cost','3','money','USD','api','actual',
      'account','complete',?,?,?)`).run(connectionId,metric,receipt,start,end);
    db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'aimlapi/2','provider_api','fixture',?,'USD',?,?,'3',?,'daily','account','complete',?)`)
      .run(connectionId,account+'-day',account,start,end,metric,receipt);
  }
  add('first','same-owner');
  assert.equal((await history(db)).costs.length,1);
  add('second','same-owner');
  assert.equal((await history(db)).costs.length,0);
  db.exec(`UPDATE cost_records SET billing_account_key='other',source_record_key='other-day' WHERE connection_id='second'`);
  assert.equal((await history(db)).costs.length,2);
});

test('dashboard filters a corrected billing currency after ranking and before taking a project page', async () => {
  using db = database();
  db.exec(migration(historyMigration));
  db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('u','upcloud','UpCloud','connected','2026-01-01',0);
    INSERT INTO project_allocation_history (connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('u','p','Build',2500,'2026-01-01'),('a','p','Build',5000,'2026-01-01');`);
  const insert = db.prepare(`INSERT INTO observations(connection_id,resource_id,metric_id,kind,value,unit,currency,
    source,quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES (?,'account',?,'cost',?,'money',?,'api','actual','account','complete',?,'2026-02-01T00:00:00.000Z','2026-03-01T00:00:00.000Z')`);
  insert.run('u','upcloud.monthly_usage_cost','100','JPY','2026-03-01T01:00:00.000Z');
  insert.run('u','upcloud.monthly_usage_cost','-0.000000000000000008','EUR','2026-03-02T01:00:00.000Z');
  insert.run('u','other','11','EUR','2026-03-02T01:00:00.000Z');
  insert.run('a','other','22','EUR','2026-03-02T01:00:00.000Z');
  const window = {from:'2026-02-28T00:00:00.000Z',to:'2026-03-01T00:00:00.000Z'};
  const options = {offset:0,limit:1,providerId:'upcloud',metricIds:['upcloud.monthly_usage_cost'],currency:'JPY'};
  assert.deepEqual(await queryProjectCosts(adapter(db),'p',window,options),[]);
  const [corrected] = await queryProjectCosts(adapter(db),'p',window,{...options,currency:'EUR'});
  assert.equal(corrected!.amount,'-0.000000000000000002');
  const [other] = await queryProjectCosts(adapter(db),'p',window,{...options,currency:'EUR',otherSection:true});
  assert.equal(other!.point.connectionId,'u');
  assert.equal(other!.point.metricId,'other');
});

test('dashboard project costs include a replacement currency kept only in current storage and deduplicate compacted captures', async () => {
  using db = database();
  db.exec(migration(historyMigration));
  db.exec(migration('0020_observation_period_identity'));
  db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('u','upcloud','UpCloud','connected','2025-01-01',0);
    INSERT INTO project_allocation_history (connection_id,project_id,project_name,weight_bps,effective_from)
    VALUES ('u','p','Build',2500,'2025-01-01');`);
  const put = (table:string,currency:string,amount:string,observed:string) =>
    db.prepare(`INSERT INTO ${table}(connection_id,resource_id,metric_id,kind,value,unit,currency,
      source,quality,coverage,completeness,observed_at,period_start,period_end)
      VALUES ('u','account','upcloud.monthly_usage_cost','cost',?,'money',?,'api','actual','account','complete',?,
      '2026-02-01T00:00:00.000Z','2026-03-01T00:00:00.000Z')`).run(amount,currency,observed);
  put('observations','JPY','100','2026-03-02T00:00:00.000Z');
  put('metric_current','JPY','100','2026-03-02T00:00:00.000Z');
  const window = {from:'2026-02-01T00:00:00.000Z',to:'2026-03-01T00:00:00.000Z'};
  const options = {offset:0,limit:4,providerId:'upcloud',includeCurrentReports:true};
  assert.equal((await queryProjectCosts(adapter(db),'p',window,options)).length,1);
  put('metric_current','EUR','48','2026-03-03T00:00:00.000Z');
  assert.deepEqual(await queryProjectCosts(adapter(db),'p',window,{...options,currency:'JPY'}),[]);
  const revised = await queryProjectCosts(adapter(db),'p',window,options);
  assert.deepEqual(revised.map(row=>[row.currency,row.amount]),[['EUR','12']]);
  // The existing archive-only API remains unchanged.
  const historical = await queryProjectCosts(adapter(db),'p',window,{offset:0,limit:4});
  assert.deepEqual(historical.map(row=>[row.currency,row.amount]),[['JPY','25']]);
});

test('dashboard daily account revisions retain every native currency from the winning capture', async () => {
  using db = database();
  db.exec(migration(historyMigration));
  db.exec(migration('0020_observation_period_identity'));
  db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
      ('n','northflank','Northflank','connected','2025-01-01',0);
    INSERT INTO project_allocation_history (connection_id,project_id,project_name,weight_bps,effective_from)
      VALUES ('n','p','Build',2500,'2025-01-01');`);
  const put = (table:string,currency:string,amount:string,observed:string) => db.prepare(`INSERT INTO ${table}
    (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES ('n','account','northflank.daily_cost','cost',?,'money',?,'api','actual','account','complete',?,
      '2026-02-01T00:00:00.000Z','2026-02-02T00:00:00.000Z')`).run(amount,currency,observed);
  put('observations','JPY','200','2026-02-02T01:00:00.000Z');
  put('observations','EUR','8','2026-02-03T01:00:00.000Z');
  put('metric_current','USD','16','2026-02-03T01:00:00.000Z');
  const window = {from:'2026-02-01T00:00:00.000Z',to:'2026-02-02T00:00:00.000Z'};
  const options = {offset:0,limit:4,providerId:'northflank',includeCurrentReports:true};
  const rows = await queryProjectCosts(adapter(db),'p',window,options);
  assert.deepEqual(rows.map(row=>[row.currency,row.amount]),[['EUR','2'],['USD','4']]);
});

test('project cost attribution excludes a confirmed void invoice while retaining an active invoice in the same period', async () => {
  using db = database();
  db.exec(migration(historyMigration));
  db.exec("UPDATE connections SET provider_id = 'posthog' WHERE id = 'a'");
  db.exec(`INSERT INTO project_allocation_history
    (connection_id,project_id,project_name,weight_bps,effective_from,effective_until)
    VALUES ('a','p','Build',10000,'2026-01-01T00:00:00.000Z',NULL)`);
  const put = db.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,
    source,quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES ('a',?,'posthog.invoice_total','cost',?,'money','EUR','api','actual','resource','complete',
      '2026-02-25T00:00:00.000Z','2026-02-01T00:00:00.000Z','2026-03-01T00:00:00.000Z')`);
  put.run('invoice/open','0');
  put.run('invoice/void','9999999999999999.81');
  const payer = await accountKey('posthog','eu/497f6eca-6276-4993-bfeb-53cbbbba6f08');
  db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_account_key,billing_currency,billed_cost,metric_id,grain,scope,resource_id,completeness,observed_at)
    VALUES ('a','stored-void','posthog/1','provider_api','invoice',?,'EUR','9999999999999999.81',
      'posthog.invoice_total','billing_cycle','resource','invoice/void','complete','2026-02-25T00:00:00.000Z')`).run(payer);
  db.prepare('INSERT INTO posthog_void_invoices VALUES (?,?,?)').run(payer,'invoice/void','2026-03-01T00:00:00.000Z');
  const amounts = await queryProjectCosts(adapter(db),'p',
    {from:'2026-02-01T00:00:00.000Z',to:'2026-03-01T00:00:00.000Z'},{offset:0,limit:10});
  assert.deepEqual(amounts.map(({point,amount}) => [point.resourceId,amount]),[['invoice/open','0']]);
});
