import { z } from 'zod';
import { addDecimal, divideDecimal, shareBps } from '../../../../../packages/pricing/src/decimal.ts';
import { utcDailyReportedCostSources } from '../../../../../packages/providers/src/forecast-sources.ts';
import { anthropicAnalyticsCostRef } from '../../../../../packages/providers/src/cost-mapping.ts';
import { loadAimlapiPostedCostEvidence } from './aimlapi-cost-evidence.ts';
import { aimlapiWalletTransactionsSourceRef } from './aimlapi-wallet-receipts.ts';
import { loadDailyCostEvidence } from './daily-cost-evidence.ts';
import { historyDate } from './history.ts';
import { openRouterActivitySourceRef } from './openrouter-activity-evidence.ts';

export const businessUnitKinds = ['articles','users','requests','items'] as const;
const sources = {
  aimlapi: { sourceRef:aimlapiWalletTransactionsSourceRef, maturityDays:0 },
  anthropic: { sourceRef:anthropicAnalyticsCostRef, maturityDays:0 },
  oci: utcDailyReportedCostSources.oci,
  openai: utcDailyReportedCostSources.openai,
  openrouter: { sourceRef:openRouterActivitySourceRef, maturityDays:0 }
} as const satisfies Record<BusinessUnitCount['provider'],{sourceRef:string;maturityDays:number}>;
export const businessCostProviders = Object.keys(sources) as (keyof typeof sources)[];
const supportedProviders = JSON.stringify(businessCostProviders);
const dayMilliseconds = 86_400_000;
export const businessUnitQuantity = z.string().regex(/^(?:0|[1-9]\d{0,29})$/);
const uuid = z.uuid();
export const businessUnitCountScope = z.strictObject({countId:uuid});
export const newBusinessUnitCount = z.strictObject({
  connectionId:uuid,projectId:uuid.nullable(),from:z.iso.date(),to:z.iso.date(),unit:z.enum(businessUnitKinds),quantity:businessUnitQuantity
});

export interface BusinessUnitCount {
  id: string;
  connectionId: string;
  connectionLabel: string;
  provider: 'aimlapi' | 'anthropic' | 'oci' | 'openai' | 'openrouter';
  projectId: string | null;
  projectLabel: string | null;
  from: string;
  to: string;
  unit: 'articles' | 'users' | 'requests' | 'items';
  quantity: string;
  revision: string;
  updatedAt: string;
}

export interface BusinessUnitCostSeries {
  currency: string;
  total: string | null;
  perUnit: string | null;
  belowPrecision: boolean;
  missingCostDays: number;
  missingAllocationDays: number;
  readings: Array<{ date: string; amount: string; observedAt: string }>;
}

export interface BusinessUnitCostReport {
  count: BusinessUnitCount;
  state: 'ready' | 'unavailable' | 'too_many';
  days: number;
  sourceRef: string;
  series: BusinessUnitCostSeries[];
}

const selectCounts = `SELECT b.id,b.connection_id AS connectionId,c.label AS connectionLabel,c.provider_id AS provider,
  b.project_id AS projectId,COALESCE(p.name,b.project_label) AS projectLabel,b.from_day AS "from",b.to_day AS "to",
  b.unit,b.quantity,b.revision,b.updated_at AS updatedAt FROM business_unit_counts b
  JOIN connections c ON c.id=b.connection_id LEFT JOIN projects p ON p.id=b.project_id`;

export async function listBusinessUnitCounts(db: D1Database, offset: number, limit: number) {
  const {results}=await db.prepare(selectCounts+' ORDER BY b.updated_at DESC,b.id LIMIT ? OFFSET ?')
    .bind(limit,offset).all<BusinessUnitCount>();
  return results;
}

function period(from: string, to: string, now: Date) {
  if (!historyDate(from) || !historyDate(to) || !Number.isFinite(now.getTime())) return null;
  const days=1+(Date.parse(to)-Date.parse(from))/dayMilliseconds;
  const end=new Date(Date.parse(to)+dayMilliseconds);
  return days>=1 && days<=31 && end<=now ? {days,end:end.toISOString().slice(0,10)} : null;
}

export async function createBusinessUnitCount(db: D1Database, input: z.infer<typeof newBusinessUnitCount>, now: Date) {
  const checked=newBusinessUnitCount.safeParse(input);
  if (!checked.success || !period(input.from,input.to,now)) return null;
  const id=crypto.randomUUID();
  const {connectionId,projectId,from,to,unit,quantity}=checked.data;
  const {meta}=await db.prepare(`INSERT INTO business_unit_counts(id,connection_id,project_id,project_label,from_day,to_day,unit,quantity,revision,updated_at)
    SELECT ?1,c.id,p.id,p.name,?4,?5,?6,?7,?8,?9 FROM connections c LEFT JOIN projects p ON p.id=?3
    WHERE c.id=?2 AND c.provider_id IN (SELECT value FROM json_each(?10)) AND (?3 IS NULL OR p.id IS NOT NULL)
    ON CONFLICT DO NOTHING`).bind(id,connectionId.toLowerCase(),projectId?.toLowerCase() ?? null,from,to,unit,quantity,
      crypto.randomUUID(),now.toISOString(),supportedProviders).run();
  return meta.changes===1 ? id : null;
}

export async function updateBusinessUnitCount(db: D1Database, id: string, revision: string, count: string, now: Date) {
  if (!uuid.safeParse(id).success || !uuid.safeParse(revision).success || !businessUnitQuantity.safeParse(count).success) return false;
  const {meta}=await db.prepare('UPDATE business_unit_counts SET quantity=?,revision=?,updated_at=? WHERE id=? AND revision=?')
    .bind(count,crypto.randomUUID(),now.toISOString(),id.toLowerCase(),revision).run();
  return meta.changes===1;
}

export async function removeBusinessUnitCount(db: D1Database, id: string, revision: string) {
  if (!uuid.safeParse(id).success || !uuid.safeParse(revision).success) return false;
  const {meta}=await db.prepare('DELETE FROM business_unit_counts WHERE id=? AND revision=?').bind(id.toLowerCase(),revision).run();
  return meta.changes===1;
}

export async function loadBusinessUnitCost(db: D1Database, id: string, now: Date): Promise<BusinessUnitCostReport|null> {
  if (!uuid.safeParse(id).success) return null;
  const count=await db.prepare(selectCounts+' WHERE b.id=?').bind(id.toLowerCase()).first<BusinessUnitCount>();
  const range=count && period(count.from,count.to,now);
  const source=count && sources[count.provider];
  if (!count || !range || !source) return null;
  const observedThrough=now.toISOString();
  const projectId=count.projectId ?? undefined;
  const evidence=count.provider==='aimlapi'
    ? await loadAimlapiPostedCostEvidence(db,count.from,range.end,observedThrough,{connectionId:count.connectionId,projectId})
    : await loadDailyCostEvidence(db,{provider:count.provider,connectionId:count.connectionId,projectId,
      start:count.from,end:range.end,observedThrough});
  const base={count,days:range.days,sourceRef:source.sourceRef};
  if (evidence.state==='too_many' || evidence.currencies.length>16) return {...base,state:'too_many',series:[]};
  if (evidence.state!=='ready' || !evidence.currencies.length) return {...base,state:'unavailable',series:[]};

  const groups=Map.groupBy(evidence.rows.filter(row=>row.amount.length<=228 && /^-?\d+(?:\.\d+)?$/.test(row.amount) &&
    Date.parse(row.observedAt)>=Date.parse(row.chargeEnd)+source.maturityDays*dayMilliseconds),row=>row.currency);
  const series=evidence.currencies.map((currency):BusinessUnitCostSeries=>{
    const costs=groups.get(currency) ?? [];
    const readings=costs.flatMap(({date,amount,observedAt,projects})=>{
      if (!count.projectId) return [{date,amount,observedAt}];
      const [rule]=projects;
      return projects.length===1 && rule?.projectId===count.projectId
        ? [{date,amount:shareBps(amount,rule.weightBps),observedAt}] : [];
    });
    const missingCostDays=range.days-costs.length;
    const missingAllocationDays=costs.length-readings.length;
    const total=readings.length===range.days ? readings.reduce((sum,{amount})=>addDecimal(sum,amount),'0') : null;
    const rate=total!==null && count.quantity!=='0' ? divideDecimal(total,count.quantity,36) : null;
    const belowPrecision=rate==='0' && total!=='0';
    return {currency,total,perUnit:belowPrecision ? null : rate,belowPrecision,missingCostDays,missingAllocationDays,readings};
  });
  return {...base,state:'ready',series};
}
