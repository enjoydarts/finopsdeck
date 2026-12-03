import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, encryptCredentials } from '../../../packages/core/src/security.ts';
import { githubOrganizationSummaryUrl } from '../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';

const date='2026-11-28', start=date+'T00:00:00.000Z', end='2026-11-29T00:00:00.000Z';
const at='2026-11-29T12:00:00.000Z', now=new Date('2026-12-02T12:00:00.000Z');
const payer=await accountKey('github','123');
const prefixed=await accountKey('github','organization-id/123');
const grant={transport:'github-app',organization:'renamed',accountId:'123',appId:'1',clientId:'client-1',installationId:'2',
  privateKey:generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'}).toString()};
const usagePath='/organizations/renamed/settings/billing/usage', tokenPath='/app/installations/2/access_tokens';
const metric='github.daily_metered_cost', absence='github/organization-absence';

async function fixture() {
  const api=await import('../src/lib/server/github-repository-costs.ts');
  const sql=new DatabaseSync(':memory:');
  sql.limits.exprDepth=100;
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(f=>f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  sql.limits.sqlLength=100_000;
  for (const id of ['app','peer']) sql.prepare("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES (?,'github',?,'connected',?,0)").run(id,id,at);
  sql.prepare("INSERT INTO outbound_oauth_grants(connection_id) VALUES ('app')").run();
  const secret=createToken();
  async function save(values=grant) {
    const encrypted=await encryptCredentials(secret,'app',values);
    sql.prepare("INSERT OR REPLACE INTO credentials(connection_id,encrypted) VALUES ('app',?)").run(encrypted);
  }
  await save();
  const plans:string[]=[];
  let beforeReceiptQuery:(()=>void)|undefined;
  function prepare(query:string,args:SQLInputValue[]=[]) {
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),run:async()=>sql.prepare(query).run(...args),
      all:async()=>{
        beforeReceiptQuery?.();
        beforeReceiptQuery=undefined;
        plans.push(...sql.prepare('EXPLAIN QUERY PLAN '+query).all(...args).map(row=>String(row.detail)));
        return {results:sql.prepare(query).all(...args)};
      },
      first:async (key?:string)=>{const row=sql.prepare(query).get(...args);return (key ? row?.[key] : row)??null;}};
  }
  const env={DB:{prepare},DATA_ENCRYPTION_KEY_V1:secret} as unknown as Env;
  const calls:string[]=[];
  function receipt(amount:string|null,{resource='organization-id/123',id='app',account=payer,observedAt=at}:{
    resource?:string;id?:string;account?:string;observedAt?:string}={}) {
    const key=amount===null ? [absence,account,start] : [metric,resource,'USD',start,end];
    sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_cost,resource_id,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,?,'provider_api',?,?,'USD',?,?,?,?,?,'daily','account',?,?)`)
      .run(id,JSON.stringify(key),amount===null?absence:'github/1',githubOrganizationSummaryUrl,account,start,end,
        amount,amount===null?resource:null,metric,amount===null?'unknown':'complete',observedAt);
  }
  async function run({amount='2.5',hook,clock=now,received=clock.toISOString(),day=date,signal}:{
    amount?:string;hook?:(path:string)=>Promise<void|Response>|void|Response;clock?:Date;received?:string;day?:string;signal?:AbortSignal}={}) {
    const fetcher:typeof fetch=async (input,init)=>{
      const url=new URL(String(input));
      calls.push(url.pathname);
      const override=await hook?.(url.pathname);
      if (override) return override;
      if (url.pathname===tokenPath) return Response.json({token:'ghs_fixture',permissions:{organization_administration:'read'},
        expires_at:new Date(Date.now()+3600_000).toISOString()});
      assert.equal(url.pathname,usagePath);
      assert.equal(new Headers(init?.headers).get('authorization'),'Bearer ghs_fixture');
      return Response.json({usageItems:[{date,organizationName:'renamed',repositoryName:'atlas',netAmount:Number(amount),
        product:'Actions',sku:'Actions Linux',quantity:1,unitType:'minutes',pricePerUnit:2.5,grossAmount:2.5,discountAmount:0}]});
    };
    return api.runGitHubRepositoryCostReport(env,'app',day,{now:clock,receivedAt:()=>received,fetcher,signal});
  }
  return {sql,calls,plans,save,receipt,run,onReceiptQuery:(action:()=>void)=>{beforeReceiptQuery=action;},info:(id='app')=>api.githubRepositoryCostConnection(env.DB,id),[Symbol.dispose]:()=>sql.close()};
}

test('only App grant connections appear and paused or reauthorization-required grants are unavailable',async()=>{
  using f=await fixture();
  assert.equal(await f.info('peer'),null);
  assert.deepEqual(await f.info(),{connection:{id:'app',label:'app',status:'connected'},available:true});
  f.sql.exec('UPDATE outbound_oauth_grants SET reauthorize=1');
  assert.equal((await f.info())?.available,false);
  f.sql.exec("UPDATE outbound_oauth_grants SET reauthorize=0; UPDATE connections SET status='paused'");
  assert.equal((await f.info())?.available,false);
  assert.equal((await f.run() as {error:string}).error,'unavailable');
  assert.deepEqual(f.calls,[]);
});

for (const [resource,amount] of [['organization-id/123','0'],['organization/former-login','-0.125']]) {
  test('verified signed USD on '+resource+' uses one installation token and one day read',async()=>{
    using f=await fixture();
    f.receipt(amount!,{resource});
    const result=await f.run({amount});
    assert.deepEqual(result,{report:{date,currency:'USD',total:amount,unattributed:'0',repositories:[{repository:'atlas',amount}],other:null,rows:1,observedAt:at}});
    assert.deepEqual(f.calls,[tokenPath,usagePath]);
    assert.ok(f.plans.some(p=>p.includes('cost_records_github_organization_connection_day')));
    assert.ok(f.plans.some(p=>p.includes('cost_records_github_organization_payer_day')));
  });
}

test('the day, payer hash, source key and current local receipt must all qualify before token minting',async()=>{
  using f=await fixture();
  for (const day of ['2026-12-02','2026-02-30','2026-11-28Z']) assert.equal((await f.run({day}) as {error:string}).error,'unavailable');
  for (const seed of [()=>{},()=>f.receipt(null),()=>f.receipt('2.5',{id:'peer'}),
    ()=>f.receipt('2.5',{account:prefixed}),()=>f.receipt('2.5',{resource:'organization-id/456'}),
    ()=>f.receipt('2.50'),()=>{f.receipt('2.5');f.receipt('2.5',{id:'peer',observedAt:'2026-12-01T05:00:00.000Z'});},
    ()=>{f.receipt('2.5');f.receipt(null,{id:'peer'});},()=>{f.receipt('2.5');f.receipt('3',{id:'peer'});},
    ()=>{f.receipt('2.5');f.sql.exec("UPDATE cost_records SET billing_currency='CAD'");}]) {
    f.sql.exec('DELETE FROM cost_records');
    seed();
    assert.deepEqual(await f.run(),{error:'unverified',status:409,retryAt:null});
  }
  assert.deepEqual(f.calls,[]);
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM login_attempts').get()?.n,0);
});

test('an upstream sum that differs by a fraction stays withheld',async()=>{
  using f=await fixture();
  f.receipt('2.500000000000000000000000001');
  assert.deepEqual(await f.run(),{error:'unverified',status:409,retryAt:null});
  assert.equal(f.calls.length,2);
});

for (const mutation of ['same amount','local alias','peer receipt','ciphertext','generation','grant epoch','reauthorize','pause']) {
  test('withholds the response when '+mutation+' changes during the provider read',async()=>{
    using f=await fixture();
    f.receipt('2.5',{resource:'organization/former-login'});
    const credential=['ciphertext','generation','grant epoch','reauthorize','pause'].includes(mutation);
    const received='2026-12-02T12:00:00.100Z';
    const result=await f.run({received,hook:async path=>{
      if (path!==(credential?tokenPath:usagePath)) return;
      switch(mutation) {
        case 'same amount': f.receipt('2.5',{resource:'organization/former-login',observedAt:received});break;
        case 'local alias': f.receipt('2.5');break;
        case 'peer receipt': f.receipt('2.5',{id:'peer',observedAt:received});break;
        case 'ciphertext': await f.save();break;
        case 'generation': f.sql.exec("UPDATE connections SET generation=generation+1 WHERE id='app'");break;
        case 'grant epoch': f.sql.exec('UPDATE outbound_oauth_grants SET version=version+1');break;
        case 'reauthorize': f.sql.exec('UPDATE outbound_oauth_grants SET reauthorize=1');break;
        case 'pause': f.sql.exec("UPDATE connections SET status='paused' WHERE id='app'");break;
      }
    }});
    assert.deepEqual(result,{error:credential?'credentialsChanged':'receiptChanged',status:409,retryAt:null});
    assert.equal(f.calls.length,credential?1:2);
  });
}

test('worker and GitHub deadlines survive the minute bucket and expire at their own boundary',async t=>{
  t.mock.timers.enable({apis:['Date'],now:+now});
  using f=await fixture();
  f.receipt('2.5');
  const worker=+now+123;
  f.sql.prepare('UPDATE connections SET retry_not_before=?').run(worker);
  assert.deepEqual(await f.run(),{error:'rate_limited',status:429,retryAt:worker});
  assert.deepEqual(f.calls,[]);
  const deadline=+now+180000;
  const denied=await f.run({clock:new Date(worker),hook:path=>path===usagePath ?
    Response.json({},{status:403,headers:{'retry-after':new Date(deadline).toUTCString()}}):undefined});
  assert.deepEqual(denied,{error:'rate_limited',status:429,retryAt:deadline});
  assert.deepEqual(await f.run({clock:new Date(deadline-1)}),denied);
  assert.equal(f.calls.length,2);
  assert.ok('report' in await f.run({clock:new Date(deadline)}));
});

test('expired history, damaged source keys, and suffixed payer IDs withhold before the minute quota',async()=>{
  using f=await fixture();
  assert.deepEqual(await f.run({day:'2020-01-01'}),{error:'unavailable',status:409,retryAt:null});
  for (const [column,value] of [['source_record_key','not-json'],['observed_at',at+'\u0000suffix'],
      ['billing_account_key',payer+'\u0000suffix'],['reported_cost','2.5\u0000suffix']] as const) {
    f.sql.exec('DELETE FROM cost_records');
    f.receipt('2.5');
    f.sql.prepare('UPDATE cost_records SET '+column+'=?').run(value);
    assert.deepEqual(await f.run(),{error:'unverified',status:409,retryAt:null},column);
  }
  await f.save({...grant,accountId:'123\u0000suffix'});
  assert.deepEqual(await f.run(),{error:'invalid_credentials',status:422,retryAt:null});
  assert.deepEqual(f.calls,[]);
});

test('equal-time peer confirmation and future peer updates preserve the local receipt',async()=>{
  using f=await fixture();
  f.receipt('2.5');
  f.receipt('2.5',{id:'peer',resource:'organization/old-login'});
  f.receipt(null,{id:'peer',observedAt:'2026-12-02T12:00:01.000Z'});
  assert.ok('report' in await f.run());
  assert.deepEqual(await f.run(),{error:'rate_limited',status:429,retryAt:+now+60_000});
  assert.equal(f.calls.length,2);
});

test('an overflow of tied same-payer rows withholds without token issuance',async()=>{
  using f=await fixture();
  f.receipt('2.5');
  for(let i=0;i<512;i++) f.receipt('2.5',{id:'peer',resource:'organization/old-'+i});
  assert.deepEqual(await f.run(),{error:'unverified',status:409,retryAt:null});
  assert.deepEqual(f.calls,[]);
});

test('a canceled action stops before minting and an abort during token issuance prevents the report read',async()=>{
  using f=await fixture();
  f.receipt('2.5');
  assert.deepEqual(await f.run({signal:AbortSignal.abort()}),{error:'timeout',status:504,retryAt:null});
  assert.deepEqual(f.calls,[]);
  const controller=new AbortController();
  assert.deepEqual(await f.run({signal:controller.signal,hook:()=>controller.abort()}),{error:'timeout',status:504,retryAt:null});
  assert.deepEqual(f.calls,[tokenPath]);
});

test('an ordinary permission denial issues no retry deadline and a token 429 is scoped to the saved grant',async t=>{
  t.mock.timers.enable({apis:['Date'],now:+now});
  using f=await fixture();
  f.receipt('2.5');
  assert.deepEqual(await f.run({hook:()=>Response.json({},{status:403})}),{error:'unauthorized',status:422,retryAt:null});
  const clock=new Date(+now+60_000),deadline=+now+600_000;
  assert.deepEqual(await f.run({clock,hook:()=>Response.json({},{status:429,headers:{'retry-after':'600'}})}),
    {error:'rate_limited',status:429,retryAt:deadline});
  f.sql.exec('UPDATE outbound_oauth_grants SET version=version+1');
  assert.ok('report' in await f.run({clock:new Date(+clock+60_000)}));
});


test('the final receipt and original grant must be current in the same database snapshot',async()=>{
  using f=await fixture();
  f.receipt('2.5');
  const result=await f.run({hook:path=>{
    if (path===usagePath) f.onReceiptQuery(()=>f.sql.exec('UPDATE outbound_oauth_grants SET version=version+1'));
  }});
  assert.ok('error' in result && result.status===409);
  assert.deepEqual(f.calls,[tokenPath,usagePath]);
});
