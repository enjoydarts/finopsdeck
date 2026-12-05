import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {test} from 'node:test';
import {createToken,encryptCredentials} from '../../../packages/core/src/security.ts';
import {openaiOrganizationCostRef} from '../../../packages/providers/src/cost-mapping.ts';
import {runOpenAiCostReport} from '../src/lib/server/openai-costs.ts';

const now = new Date('2026-12-02T12:00:00Z');
const range = {from:'2026-11-29',to:'2026-11-30'};
const connection = '00000000-0000-4000-8000-000000000913';
const apiKey = 'synthetic-admin-credential';

async function fixture(sql: DatabaseSync) {
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0001_initial.sql',import.meta.url),'utf8'));
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0015_cost_records.sql',import.meta.url),'utf8'));
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0019_collection_retry.sql',import.meta.url),'utf8'));
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0072_openai_daily_cost_coverage.sql',import.meta.url),'utf8'));
  const encryptionKey = createToken();
  const encrypted = await encryptCredentials(encryptionKey,connection,{apiKey});
  sql.prepare("INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES (?,'openai','fixture','connected',?,?)")
    .run(connection,now.toISOString(),now.getTime());
  sql.prepare('INSERT INTO credentials (connection_id,encrypted) VALUES (?,?)').run(connection,encrypted);
  function prepare(query: string, values: SQLInputValue[] = []) {
    return {
      bind: (...parameters: SQLInputValue[]) => prepare(query,parameters),
      run: async () => sql.prepare(query).run(...values),
      all: async () => ({results:sql.prepare(query).all(...values)}),
      first: async (column?: string) => {
        const row = sql.prepare(query).get(...values);
        return (column === undefined ? row : row?.[column]) ?? null;
      }
    };
  }
  return {DB:{prepare},DATA_ENCRYPTION_KEY_V1:encryptionKey} as unknown as Env;
}

test('pausing an OpenAI connection during pagination stops further requests using its Admin key',async () => {
  using sql = new DatabaseSync(':memory:');
  const env = await fixture(sql);
  const firstDay = Date.parse('2026-11-29T00:00:00Z') / 1000;
  let requests = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const grouping = url.searchParams.get('group_by') ?? url.searchParams.get('group_by[]');
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+apiKey);
    requests += 1;
    if (requests === 1) sql.prepare("UPDATE connections SET status = 'paused' WHERE id = ?").run(connection);
    const start_time = url.searchParams.has('page') ? firstDay + 86400 : firstDay;
    const has_more = requests === 1;
    return Response.json({object:'page',has_more,next_page:has_more ? 'continuation' : null,
      data:[{object:'bucket',start_time,end_time:start_time+86400,results:[
        {object:'organization.costs.result',amount:{value:0.05,currency:'usd'},project_id:grouping ? 'proj_fixture' : null}
      ]}]});
  };
  const result = await runOpenAiCostReport(env,connection,{from:'2026-11-29',to:'2026-11-30'},'project_id',{now,fetcher});
  assert.deepEqual(result,{error:'credentialsChanged',status:409,retryAt:null});
  assert.equal(requests,1);
});

function totalResponse() {
  const start_time = Date.parse('2026-11-29T00:00:00Z') / 1000;
  return Response.json({object:'page',has_more:false,next_page:null,data:[
    {object:'bucket',start_time,end_time:start_time+86400,results:[
      {object:'organization.costs.result',amount:{value:3.25,currency:'usd'},project_id:null}
    ]}
  ]});
}

test('the saved comparison captures the ledger before a collection can replace its receipt during the provider read',async () => {
  using sql = new DatabaseSync(':memory:');
  const env = await fixture(sql);
  const receipt = '2026-12-01T12:00:00.000Z';
  sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,
    charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,'usd-day','openai/1','provider_api',?,'USD','2026-11-29T00:00:00.000Z','2026-11-30T00:00:00.000Z',
    '3.250000000000000001','openai.daily_cost','daily','account','complete',?)`)
    .run(connection,openaiOrganizationCostRef,receipt);
  let requests = 0;
  const fetcher: typeof fetch = async () => {
    if (requests++ === 0) {
      sql.prepare("UPDATE cost_records SET reported_cost='99',observed_at=? WHERE connection_id=?")
        .run(new Date(+now+1_000).toISOString(),connection);
    }
    return totalResponse();
  };
  const result = await runOpenAiCostReport(env,connection,range,'project_id',{now,fetcher});
  assert.ok('report' in result);
  assert.equal(requests,2);
  assert.deepEqual(result.savedReconciliation,{state:'ready',rows:[{day:'2026-11-29',currency:'USD',
    liveTotal:'3.25',savedTotal:'3.250000000000000001',savedObservedAt:receipt,
    difference:'-0.000000000000000001',status:'different'}]});
});

for (const stage of ['baseline','grouped']) {
  for (const status of [429,503]) {
    test(`a ${stage} ${status} delays manual reads beyond the global one-minute quota`,async t => {
      t.mock.timers.enable({apis:['Date'],now:+now});
      using sql = new DatabaseSync(':memory:');
      const env = await fixture(sql);
      const deadline = +now + 600_000;
      let requests = 0;
      const fetcher: typeof fetch = async input => {
        requests++;
        if (Date.now() >= deadline || (stage==='grouped' && !new URL(String(input)).searchParams.has('group_by'))) return totalResponse();
        return Response.json({error:{code:'synthetic_error'}},{status,headers:{'Retry-After':new Date(deadline).toUTCString()}});
      };
      const read = () => runOpenAiCostReport(env,connection,range,'project_id',{now:new Date(),fetcher});
      const first = await read();
      const code = status===429 ? 'rate_limited' : 'upstream_error';
      if (stage==='baseline') {
        assert.deepEqual(first,{error:code,status:status===429 ? 429 : 502,retryAt:deadline});
      } else {
        assert.ok('report' in first);
        assert.deepEqual(first.report.breakdownError,{code,retryAt:deadline});
        assert.equal(first.report.days[0]?.currencies[0]?.total,'3.25');
      }
      t.mock.timers.setTime(deadline-1);
      assert.deepEqual(await read(),{error:'rate_limited',status:429,retryAt:deadline});
      assert.equal(requests,stage==='baseline' ? 1 : 2);
      t.mock.timers.setTime(deadline);
      assert.ok('report' in await read());
    });
  }
}

test('collector backoff suppresses manual reads and leaves the global quota available',async () => {
  using sql = new DatabaseSync(':memory:');
  const env = await fixture(sql);
  const deadline = +now + 600_000;
  sql.prepare('UPDATE connections SET retry_not_before = ? WHERE id = ?').run(deadline,connection);
  let requests = 0;
  const fetcher = async () => { requests++; return totalResponse(); };
  const read = () => runOpenAiCostReport(env,connection,range,'project_id',{now,fetcher});
  assert.deepEqual(await read(),{error:'rate_limited',status:429,retryAt:deadline});
  assert.equal(requests,0);
  sql.prepare('UPDATE connections SET retry_not_before = 0 WHERE id = ?').run(connection);
  assert.ok('report' in await read());
  assert.equal(requests,2);
});

for (const stage of ['baseline','grouped']) {
  test(`out-of-range ${stage} retry deadlines are safe for display and subsequent reads`,async t => {
    t.mock.timers.enable({apis:['Date'],now:+now});
    using sql = new DatabaseSync(':memory:');
    const env = await fixture(sql);
    const fetcher: typeof fetch = async input => {
      if (Date.now()>+now || (stage==='grouped' && !new URL(String(input)).searchParams.has('group_by'))) return totalResponse();
      return Response.json({},{status:503,headers:{'Retry-After':'8640000000000'}});
    };
    const read = () => runOpenAiCostReport(env,connection,range,'project_id',{now:new Date(),fetcher});
    const first = await read();
    if (stage==='grouped') {
      assert.ok('report' in first);
      assert.deepEqual(first.report.breakdownError,{code:'upstream_error',retryAt:null});
    } else {
      assert.deepEqual(first,{error:'upstream_error',status:502,retryAt:null});
    }
    t.mock.timers.setTime(+now+60_000);
    assert.ok('report' in await read());
  });
}
