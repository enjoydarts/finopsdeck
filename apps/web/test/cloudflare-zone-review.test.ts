import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createToken } from '../../../packages/core/src/security.ts';
import {
  isCloudflareZoneToken, openCloudflareZoneReview, sealCloudflareZoneComparison, sealCloudflareZonePage
} from '../src/lib/server/cloudflare-zone-review.ts';

const scope = {connectionId:'connection',generation:3,memberId:'member',encrypted:'original-credential-envelope',page:2};
const now = new Date('2026-12-04T14:00:00Z');
const zoneId = 'a'.repeat(32);

test('zone page proof authorizes only returned IDs on the same page, connection, and credential grant', async () => {
  const key = createToken();
  const ids = [zoneId,...Array.from({length:49},(_, index) => index.toString(16).padStart(32,'0'))];
  const token = await sealCloudflareZonePage(key,scope,ids,now);
  assert.ok(isCloudflareZoneToken(token));
  assert.ok(!token.includes(zoneId));
  const request = {operation:'readZone',token,zoneId} as const;
  assert.deepEqual(await openCloudflareZoneReview(key,scope,request,now),{operation:'readZone',zoneId});
  assert.equal(await openCloudflareZoneReview(key,scope,{...request,zoneId:'b'.repeat(32)},now),null);
  for (const changed of [{page:1},{memberId:'other'},{connectionId:'other'},{generation:4},{encrypted:'changed'}]) {
    assert.equal(await openCloudflareZoneReview(key,{...scope,...changed},request,now),null);
  }
  assert.equal(await openCloudflareZoneReview(key,scope,request,new Date(now.getTime()+5*60_000)),null);
  assert.equal(await openCloudflareZoneReview(key,scope,{operation:'compareZone',token},now),null);
});

test('zone comparison proof returns only the exact subscription ID and name for that operation', async () => {
  const key = createToken();
  const comparison = {subscriptionId:'renewal-42',zoneName:'zone.example'};
  const token = await sealCloudflareZoneComparison(key,scope,comparison,now);
  assert.ok(isCloudflareZoneToken(token));
  for (const value of Object.values(comparison)) assert.ok(!token.includes(value));
  assert.deepEqual(await openCloudflareZoneReview(key,scope,{operation:'compareZone',token},now),
    {operation:'compareZone',...comparison});
  assert.equal(await openCloudflareZoneReview(key,scope,{operation:'readZone',token,zoneId},now),null);
  const [version,iv,ciphertext] = token.split('.');
  const changed = ciphertext![0] === 'a' ? 'b' : 'a';
  assert.equal(await openCloudflareZoneReview(key,scope,{
    operation:'compareZone',token:`${version}.${iv}.${changed}${ciphertext!.slice(1)}`
  },now),null);
});
