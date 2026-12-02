import type { OciCostReportLine } from '../../../../../packages/providers/oci/cost-report.ts';
import { addDecimal, multiplyDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';

const groupDisplayLimit = 30;
type Side = 'previous' | 'current';
type NativeTotals = Partial<Record<Side, string>>;
type Group = Partial<Record<Side, {quantity: string; price: string}>>;
interface DriverGroup {
  tenancy: string;
  subscription: string;
  service: string;
  region: string;
  compartment: string;
  resource: string | null;
  sku: string;
  unit: string;
  previousQuantity: string;
  currentQuantity: string;
  previousPrice: string;
  currentPrice: string;
  volume: string;
  rate: string;
  delta: string;
}

function scope(lines: readonly OciCostReportLine[]) {
  const subscriptions = new Set<string>();
  for (const line of lines) {
    if (!line.subscription) return null;
    subscriptions.add(JSON.stringify([line.tenancy,line.subscription]));
  }
  return [...subscriptions].sort().join('\n');
}

function span(lines: readonly OciCostReportLine[]) {
  let start = lines[0]!.start;
  let end = lines[0]!.end;
  for (const line of lines) {
    if (line.start < start) start = line.start;
    if (line.end > end) end = line.end;
  }
  return {start,end,rows:lines.length};
}

function groupKey(line: OciCostReportLine) {
  const {tenancy,subscription,service,region,compartment,resource,sku,unit,overage,currency} = line;
  return subscription && service && region && compartment && sku && unit && overage !== null
    ? JSON.stringify([tenancy,subscription,service,region,compartment,resource,sku,unit,overage,currency]) : null;
}

function isUsable(line: OciCostReportLine): line is OciCostReportLine & {quantity:string;unitPrice:string} {
  return !line.correction && line.quantity !== null && line.unitPrice !== null &&
    !line.quantity.startsWith('-') && !line.unitPrice.startsWith('-') &&
    multiplyDecimal(line.quantity,line.unitPrice) === line.amount;
}

function byMagnitude(a: DriverGroup, b: DriverGroup) {
  const absolute = (value: string) => value.startsWith('-') ? value.slice(1) : value;
  const difference = subtractDecimal(absolute(b.delta),absolute(a.delta));
  return difference === '0' ? 0 : difference.startsWith('-') ? -1 : 1;
}

export function compareOciCostReports(previous: readonly OciCostReportLine[], current: readonly OciCostReportLine[], now: string) {
  if (!previous.length || !current.length) return {state:'period_mismatch' as const};
  const spans = {previous:span(previous),current:span(current)};
  if (spans.previous.end > spans.current.start || spans.current.end > now) return {state:'period_mismatch' as const};
  const previousScope = scope(previous);
  if (!previousScope || previousScope !== scope(current)) return {state:'scope_mismatch' as const};

  const references = new Map<string, OciCostReportLine>();
  for (const line of [...previous,...current]) {
    const id = JSON.stringify([line.tenancy,line.reference]);
    if (references.has(id)) return {state:'duplicate' as const};
    references.set(id,line);
  }
  const blockedGroups = new Set<string>();
  const resolvedCorrections = new Set<OciCostReportLine>();
  for (const line of references.values()) {
    if (!line.correction || resolvedCorrections.has(line)) continue;
    const path = new Set<OciCostReportLine>();
    let correction: OciCostReportLine | undefined = line;
    while (correction?.correction && !resolvedCorrections.has(correction)) {
      if (path.has(correction)) return {state:'correction_cycle' as const};
      path.add(correction);
      const target: OciCostReportLine | undefined = references.get(JSON.stringify([correction.tenancy,correction.backReference]));
      const key = target && groupKey(target);
      if (key) blockedGroups.add(key);
      correction = target;
    }
    for (const visited of path) resolvedCorrections.add(visited);
  }

  const totals = new Map<string, NativeTotals>();
  const groups = new Map<string, Group & {line: OciCostReportLine}>();
  for (const side of ['previous','current'] as const) {
    for (const line of side === 'previous' ? previous : current) {
      const total = totals.get(line.currency) ?? {};
      total[side] = addDecimal(total[side] ?? '0',line.amount);
      totals.set(line.currency,total);

      const key = groupKey(line);
      if (!key || blockedGroups.has(key)) continue;
      const group = groups.get(key) ?? {line};
      const subtotal = group[side];
      if (!isUsable(line) || subtotal && subtotal.price !== line.unitPrice) {
        blockedGroups.add(key);
        continue;
      }
      group[side] = {quantity:addDecimal(subtotal?.quantity ?? '0',line.quantity),price:line.unitPrice};
      groups.set(key,group);
    }
  }

  const byCurrency = new Map<string, DriverGroup[]>();
  for (const [key,group] of groups) {
    const {previous,current,line} = group;
    if (blockedGroups.has(key) || !previous || !current) continue;
    const volume = multiplyDecimal(subtractDecimal(current.quantity,previous.quantity),previous.price);
    const rate = multiplyDecimal(current.quantity,subtractDecimal(current.price,previous.price));
    const entry = {
      tenancy:line.tenancy,subscription:line.subscription!,service:line.service!,region:line.region!,
      compartment:line.compartment!,resource:line.resource,
      sku:line.sku!,unit:line.unit!,
      previousQuantity:previous.quantity,currentQuantity:current.quantity,previousPrice:previous.price,currentPrice:current.price,
      volume,rate,delta:addDecimal(volume,rate)
    };
    const entries = byCurrency.get(line.currency) ?? [];
    entries.push(entry);
    byCurrency.set(line.currency,entries);
  }

  const comparisons = [...totals.keys()].sort().map(currency => {
    const {previous,current} = totals.get(currency)!;
    const delta = previous !== undefined && current !== undefined ? subtractDecimal(current,previous) : null;
    const entries = byCurrency.get(currency) ?? [];
    let volume = '0';
    let rate = '0';
    for (const entry of entries) {
      volume = addDecimal(volume,entry.volume);
      rate = addDecimal(rate,entry.rate);
    }
    return {
      currency,previous:previous ?? null,current:current ?? null,delta,
      volume:entries.length ? volume : null,rate:entries.length ? rate : null,
      residual:delta === null ? null : subtractDecimal(delta,addDecimal(volume,rate)),
      matched:entries.length,groups:entries.sort(byMagnitude).slice(0,groupDisplayLimit)
    };
  });
  return {state:'ready' as const,spans,comparisons};
}
