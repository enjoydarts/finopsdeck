import assert from 'node:assert/strict';
import {readdirSync,readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import test from 'node:test';
import {createToken,decryptCredentials,encryptCredentials} from '../../../packages/core/src/security.ts';
import {replaceAnthropicKey} from '../src/lib/server/anthropic-key-recovery.ts';

const id='fixture-connection';
const old='old-api-key-fixture';
const replacement='new-admin-key-fixture';
const org='00000000-0000-4000-8000-000000000001';
const other='00000000-0000-4000-8000-000000000002';

async function fixture(sql:DatabaseSync){
  for(const file of readdirSync(new URL('../../../packages/db/migrations/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort()){
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+file,import.meta.url),'utf8'));
  }
  function prepare(query:string,args:SQLInputValue[]=[]){
    const stmt=sql.prepare(query);
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),
      first:async()=>stmt.get(...args)??null,
      run:async()=>({meta:stmt.run(...args)})};
  }
  const db={prepare,batch:async(rows:ReturnType<typeof prepare>[])=>{
    sql.exec('BEGIN');
    try{const writes=await Promise.all(rows.map(row=>row.run()));sql.exec('COMMIT');return writes;}
    catch(cause){sql.exec('ROLLBACK');throw cause;}
  }};
  const key=createToken(), cipher=await encryptCredentials(key,id,{apiKey:old});
  sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,last_error,
    retry_not_before,retry_count,lease_token,lease_until) VALUES (?,'anthropic','Organization','partial','2026-11-30',0,'unauthorized',50,2,'old-lease',500)`).run(id);
  sql.prepare('INSERT INTO credentials VALUES (?,?)').run(id,cipher);
  const env={DB:db,DATA_ENCRYPTION_KEY_V1:key} as unknown as Env;
  const stored=()=>String(sql.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(id)?.encrypted);
  return {env,stored,cipher,key};
}
function vendor(options:{denied?:boolean;other?:boolean;identityStatus?:number}={}):typeof fetch{
  return async(input,init)=>{
    const url=new URL(String(input)), headers=new Headers(init?.headers);
    assert.equal(url.origin,'https://api.anthropic.com');
    assert.equal(init?.method,'GET');
    assert.equal(init?.redirect,'manual');
    if(url.pathname==='/v1/organizations/me'){
      assert.equal(url.search,'');
      assert.equal(headers.get('anthropic-version'),'2026-10-21');
      if (options.identityStatus) return new Response(null,{status:options.identityStatus});
      return Response.json({type:'organization',id:options.other&&headers.get('x-api-key')===replacement?other:org,name:'private-fixture-org'});
    }
    assert.equal(headers.get('x-api-key'),replacement);
    assert.match(url.pathname,/^\/v1\/organizations\/analytics\/(?:cost|usage)$/);
    return options.denied
      ? new Response(null,{status:403})
      : Response.json({has_more:false,next_page:null,data_refreshed_at:null,data:[]});
  };
}
function existingData(sql:DatabaseSync){
  sql.prepare(`INSERT INTO observations(connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,
    completeness,observed_at) VALUES (?,'account','anthropic.daily_usage_requests','period_total','1','requests',
    'api','actual','account','complete','2026-11-30T00:00:00.000Z')`).run(id);
}
test('Anthropic replaces an empty rejected connection after verifying both organization reports',async()=>{
  using sql=new DatabaseSync(':memory:');
  const {env,stored,cipher,key}=await fixture(sql);
  assert.equal(await replaceAnthropicKey(env,id,replacement,vendor({denied:true})),'denied');
  assert.equal(stored(),cipher);
  assert.equal(await replaceAnthropicKey(env,id,replacement,vendor()),'updated');
  assert.deepEqual(await decryptCredentials(key,id,stored()),{apiKey:replacement});
  const found=sql.prepare('SELECT generation,status,last_error,lease_token,retry_count FROM connections WHERE id=?').get(id);
  assert.deepEqual(Object.values(found!),[1,'pending',null,null,0]);
});
test('Anthropic retains existing data only when both keys identify the same organization',async()=>{
  using sql=new DatabaseSync(':memory:');
  const {env,stored,cipher}=await fixture(sql);
  existingData(sql);
  assert.equal(await replaceAnthropicKey(env,id,replacement,vendor({other:true})),'different_organization');
  assert.equal(stored(),cipher);
  assert.equal(await replaceAnthropicKey(env,id,replacement,vendor()),'updated');
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM observations').get()?.n,1);
});
test('Anthropic distinguishes an identity lookup throttle or outage from an organization mismatch',async()=>{
  using sql=new DatabaseSync(':memory:');
  const {env,stored,cipher}=await fixture(sql);
  existingData(sql);
  assert.equal(await replaceAnthropicKey(env,id,replacement,vendor({identityStatus:429})),'throttled');
  assert.equal(await replaceAnthropicKey(env,id,replacement,vendor({identityStatus:503})),'unavailable');
  assert.equal(stored(),cipher);
});
test('Anthropic replacement cannot attach to a previously unidentified account after a concurrent collection',async()=>{
  using sql=new DatabaseSync(':memory:');
  const {env,stored,cipher}=await fixture(sql);
  let created=false;
  const read=vendor();
  const fetcher:typeof fetch=(input,init)=>{
    if(!created){created=true;existingData(sql);}
    return read(input,init);
  };
  assert.equal(await replaceAnthropicKey(env,id,replacement,fetcher),'conflict');
  assert.equal(stored(),cipher);
});
