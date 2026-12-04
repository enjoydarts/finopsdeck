import { decryptCredentials, encryptCredentials } from '../../../../../packages/core/src/security.ts';

const selectionLifetime = 5 * 60_000;
const zoneIdPattern = /^[a-f0-9]{32}$/i;
const subscriptionIdPattern = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

type ZoneReviewScope = {connectionId:string;generation:number;memberId:string;encrypted:string;page:number};
type ZoneComparison = {zoneName:string;subscriptionId:string};
export type CloudflareZoneOperation = 'readZone' | 'compareZone';
export type CloudflareZoneRequest = {operation:'readZone';token:string;zoneId:string} | {operation:'compareZone';token:string};
type ZoneSelection = {operation:'readZone';zoneId:string} | ({operation:'compareZone'} & ZoneComparison);

export function isCloudflareZoneToken(value:unknown):value is string {
  return typeof value === 'string' && value.length <= 2500 && /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/.test(value);
}

export function isCloudflareZoneId(value:unknown):value is string {
  return typeof value === 'string' && zoneIdPattern.test(value);
}

function zoneReviewContext(scope:ZoneReviewScope, operation:CloudflareZoneOperation) {
  const {connectionId,generation,memberId,encrypted,page} = scope;
  return 'cloudflare-zone-review:' + JSON.stringify([operation,connectionId,generation,memberId,encrypted,page]);
}

export function sealCloudflareZonePage(key:string, scope:ZoneReviewScope, zoneIds:string[], now:Date) {
  return encryptCredentials(key,zoneReviewContext(scope,'readZone'),{
    ids:zoneIds.join(','),expires:String(now.getTime()+selectionLifetime)
  });
}

export function sealCloudflareZoneComparison(key:string, scope:ZoneReviewScope, comparison:ZoneComparison, now:Date) {
  return encryptCredentials(key,zoneReviewContext(scope,'compareZone'),{
    ...comparison,expires:String(now.getTime()+selectionLifetime)
  });
}

export async function openCloudflareZoneReview(key:string, scope:ZoneReviewScope, request:CloudflareZoneRequest,
  now:Date):Promise<ZoneSelection|null> {
  if (!isCloudflareZoneToken(request.token)) return null;
  try {
    const state = await decryptCredentials(key,zoneReviewContext(scope,request.operation),request.token);
    const expires = Number(state.expires);
    if (!Number.isSafeInteger(expires) || expires <= now.getTime()) return null;
    if (request.operation === 'readZone') {
      return isCloudflareZoneId(request.zoneId) && state.ids?.split(',').includes(request.zoneId)
        ? {operation:request.operation,zoneId:request.zoneId} : null;
    }
    return state.zoneName && state.subscriptionId && subscriptionIdPattern.test(state.subscriptionId)
      ? {operation:request.operation,zoneName:state.zoneName,subscriptionId:state.subscriptionId} : null;
  } catch {
    return null;
  }
}
