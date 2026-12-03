import type { CostEvidence } from '../../../../../packages/plugin-sdk/src/index.ts';
import { addDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';

type Zone = [id:string,name:string,amount:string];
type Partition = [currency:string,unattributed:string,zones:Zone[]];
type Bucket = {currency:string;amount:string|null;sourceAmount?:string;zones?:CostEvidence['cloudflareZoneBilledCost']};
const maximumZones = 256;
const maximumBytes = 16_384;
const validCurrency = /^[A-Z]{3}$/;
const validId = /^[a-f0-9]{32}$/;
const validName = /^[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]{1,253}$/u;
const validAmount = /^-?(?:0|[1-9]\d{0,239})(?:\.\d{1,240})?$/;
const negativeAmount = /^-.*[1-9]/;

function validZone(value:unknown):value is Zone {
  if (!Array.isArray(value) || value.length !== 3) return false;
  const [id,name,amount] = value;
  return typeof id === 'string' && validId.test(id) && typeof name === 'string' && name === name.trim() &&
    validName.test(name) && typeof amount === 'string' && validAmount.test(amount);
}

function partitionTotal(zones:readonly Zone[], unassigned:string) {
  return zones.reduce((total,zone)=>addDecimal(total,zone[2]),unassigned);
}

function combineBuckets(currency:string,buckets:Bucket[]):Partition|null {
  if (!validCurrency.test(currency)) return null;
  const combined = new Map<string,Zone>();
  let unattributed = '0';
  for (const {amount,sourceAmount,zones:proof} of buckets) {
    if (amount === null || !validAmount.test(amount) || sourceAmount === undefined || !validAmount.test(sourceAmount) ||
      subtractDecimal(sourceAmount,amount) !== '0' || !proof || typeof proof.unattributed !== 'string' ||
      !validAmount.test(proof.unattributed) || !Array.isArray(proof.zones) || proof.zones.length > maximumZones) return null;
    const entries:Zone[] = [];
    for (const candidate of proof.zones) {
      const entry = candidate && [candidate.id,candidate.name,candidate.amount];
      if (!validZone(entry)) return null;
      entries.push(entry);
    }
    if (new Set(entries.map(zone=>zone[0])).size !== entries.length ||
      subtractDecimal(partitionTotal(entries,proof.unattributed),amount) !== '0') return null;
    unattributed = addDecimal(unattributed,proof.unattributed);
    for (const [id,label,value] of entries) {
      const previous = combined.get(id);
      const name = !previous || previous[1] === id || label !== id && label < previous[1] ? label : previous[1];
      combined.set(id,[id,name,addDecimal(previous?.[2] ?? '0',value)]);
    }
    if (combined.size > maximumZones) return null;
  }
  const zones = [...combined.keys()].sort().map(id=>combined.get(id)!);
  return zones.every(validZone) && validAmount.test(unattributed) ? [currency,unattributed,zones] : null;
}

/** Same-day, same-currency attribution is retained only if every billed bucket reconciles. */
export function encodeCloudflareZoneCharges(buckets:readonly Bucket[]):string|null {
  const partitions = [...Map.groupBy(buckets,bucket=>bucket.currency)].sort(([a],[b])=>a.localeCompare(b))
    .map(([currency,rows])=>combineBuckets(currency,rows)).filter(partition=>partition !== null);
  if (!partitions.length) return null;
  const encoded = JSON.stringify(partitions);
  return new TextEncoder().encode(encoded).byteLength <= maximumBytes ? encoded : null;
}

export function readCloudflareZoneCharges(encoded:string|null,currency:string,expectedTotal:string,{ordinaryOnly = false} = {}) {
  if (encoded === null) return undefined;
  const partitions:unknown = JSON.parse(encoded);
  if (!Array.isArray(partitions)) return undefined;
  const matching = partitions.filter(row=>Array.isArray(row) && row[0] === currency);
  if (matching.length !== 1 || !Array.isArray(matching[0]) || matching[0].length !== 3) return undefined;
  const [,unattributed,zones] = matching[0];
  if (typeof unattributed !== 'string' || !validAmount.test(unattributed) || !Array.isArray(zones) || zones.length > maximumZones ||
    !zones.every(validZone) || new Set(zones.map(zone=>zone[0])).size !== zones.length) return undefined;
  if (ordinaryOnly && (negativeAmount.test(unattributed) || zones.some(zone=>negativeAmount.test(zone[2])))) return undefined;
  if (subtractDecimal(partitionTotal(zones,unattributed),expectedTotal) !== '0') return undefined;
  return zones.map(([id,label,amount])=>({id:'zone/'+id,label,amount}));
}
