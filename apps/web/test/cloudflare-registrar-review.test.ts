import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createToken} from '../../../packages/core/src/security.ts';
import {openRegistrarPageToken,sealRegistrarPageToken} from '../src/lib/server/cloudflare-billing-evidence.ts';

test('Registrar continuation tokens bind the cursor and page to the member and active connection generation',async () => {
  const key = createToken();
  const scope = {connectionId:'connection-a',generation:2,memberId:'member-a'};
  const now = new Date('2026-12-04T14:00:00Z');
  const cursor = '+/=opaque-registrar-cursor';
  const sealed = await sealRegistrarPageToken(key,scope,2,cursor,now);
  assert.ok(!sealed.includes(cursor));
  assert.equal(await openRegistrarPageToken(key,scope,2,sealed,now),cursor);
  assert.equal(await openRegistrarPageToken(key,scope,3,sealed,now),null);
  assert.equal(await openRegistrarPageToken(key,{...scope,memberId:'member-b'},2,sealed,now),null);
  assert.equal(await openRegistrarPageToken(key,{...scope,connectionId:'connection-b'},2,sealed,now),null);
  assert.equal(await openRegistrarPageToken(key,{...scope,generation:3},2,sealed,now),null);
  assert.equal(await openRegistrarPageToken(key,scope,2,sealed,new Date(now.getTime()+31*60_000)),null);
  const [version,iv,ciphertext] = sealed.split('.');
  const changed = ciphertext![0] === 'a' ? 'b' : 'a';
  assert.equal(await openRegistrarPageToken(key,scope,2,`${version}.${iv}.${changed}${ciphertext!.slice(1)}`,now),null);
});
