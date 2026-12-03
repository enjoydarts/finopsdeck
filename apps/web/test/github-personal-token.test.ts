import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, decryptCredentials, encryptCredentials } from '../../../packages/core/src/security.ts';
import { replaceGitHubPersonalToken, verifyGitHubPersonalToken } from '../src/lib/server/github-personal.ts';

const connectionId = 'personal-fixture';
const date = '2026-12-01T12:00:00.000Z';
const apiKey = 'new-test-token';

function vendor({id = 123, login = 'renamed', billingStatus = 200, onRead}: {
  id?: number; login?: string; billingStatus?: number; onRead?: () => void;
} = {}): typeof fetch {
  return async (request,init) => {
    const url = new URL(String(request));
    assert.equal(url.origin,'https://api.github.com');
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer ' + apiKey);
    if (url.pathname === '/user') {
      onRead?.();
      return Response.json({login,id,type:'User'});
    }
    assert.ok(['/usage/summary','/ai_credit/usage'].some(route => url.pathname === `/users/${login}/settings/billing${route}`));
    if (billingStatus === 429) return new Response(null,{status:429,headers:{'retry-after':'30'}});
    if (billingStatus !== 200) return new Response(null,{status:billingStatus});
    return Response.json({user:login,timePeriod:{year:2026,month:11,day:30},usageItems:[]});
  };
}

async function savedConnection(sql: DatabaseSync) {
  const directory = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(directory).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,directory),'utf8'));
  }
  function prepare(query: string, args: SQLInputValue[] = []) {
    const statement = sql.prepare(query);
    return {bind:(...values: SQLInputValue[]) => prepare(query,values),
      first:async () => statement.get(...args) ?? null,run:() => ({meta:statement.run(...args)})};
  }
  const key = createToken();
  const original = await encryptCredentials(key,connectionId,{apiKey:'expired-fixture',username:'previous',githubUserId:'123'});
  sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token,generation)
    VALUES (?,'github','GitHub','paused',?,0,'old-lease',4)`).run(connectionId,date);
  sql.prepare('INSERT INTO credentials VALUES (?,?)').run(connectionId,original);
  const DB = {prepare,async batch(rows: ReturnType<typeof prepare>[]) {
    sql.exec('BEGIN');
    try { const result = rows.map(row => row.run());sql.exec('COMMIT');return result; }
    catch (error) { sql.exec('ROLLBACK');throw error; }
  }};
  return {env:{DB,DATA_ENCRYPTION_KEY_V1:key} as unknown as Env, key, original,
    stored:() => String(sql.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(connectionId)?.encrypted)};
}

test('personal GitHub setup requires matching profile and readable report, and keeps only billing credentials', async () => {
  assert.deepEqual(await verifyGitHubPersonalToken({username:'RENAMED',apiKey},vendor(),date),{
    status:'ok',credentials:{apiKey,username:'renamed',githubUserId:'123'}
  });
  assert.deepEqual(await verifyGitHubPersonalToken({username:'other',apiKey},vendor(),date),{status:'denied'});
  assert.deepEqual(await verifyGitHubPersonalToken({username:'renamed',apiKey},vendor({billingStatus:403}),date),{status:'denied'});
  assert.deepEqual(await verifyGitHubPersonalToken({username:'renamed',apiKey},vendor({billingStatus:404}),date),{status:'unavailable'});
  assert.deepEqual(await verifyGitHubPersonalToken({username:'renamed',apiKey},vendor({billingStatus:429}),date),{status:'throttled'});
});

test('replacement is bound to the saved id, works after rename and preserves a paused connection', async () => {
  using sql = new DatabaseSync(':memory:');
  const {env,key,original,stored} = await savedConnection(sql);
  assert.equal(await replaceGitHubPersonalToken(env,connectionId,apiKey,vendor({id:456}),date),'denied');
  assert.equal(stored(),original);
  assert.equal(await replaceGitHubPersonalToken(env,connectionId,apiKey,vendor(),date),'updated');
  assert.deepEqual(await decryptCredentials(key,connectionId,stored()),{apiKey,username:'renamed',githubUserId:'123'});
  assert.deepEqual(Object.values(sql.prepare('SELECT status,generation,lease_token FROM connections').get()!),['paused',5,null]);
});

test('a concurrent connection generation change rejects replacement', async () => {
  using sql = new DatabaseSync(':memory:');
  const {env,original,stored} = await savedConnection(sql);
  const second = {onRead:() => {sql.exec('UPDATE connections SET generation=generation+1');}};
  assert.equal(await replaceGitHubPersonalToken(env,connectionId,apiKey,vendor(second),date),'conflict');
  assert.equal(stored(),original);
});
