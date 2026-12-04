import { evaluateDailyCostAnomaly, type DailyCostAnomaly } from '../../../../../packages/pricing/src/anomalies.ts';
import { githubPersonalMeteredMetric, validGitHubCostAmount } from './github-cost-coverage.ts';
import { githubScheduledProductReceiptSql, readGitHubProductDetails } from './github-cost-product-receipts.ts';

export interface GitHubScheduledProducts {
  receiptProof:string;
  assessments:Array<{id:string;label:string;amount:string;assessment:DailyCostAnomaly|null;
    previousObservedAt:string|null;previousAmount:string|null}>;
}

export const githubScheduledProductOptIn='c.id=(SELECT github_product_connection_id FROM cost_anomaly_notification_settings WHERE id=1)';
const maxDays=29, maxCandidates=16, maxEntries=1024, maxBytes=64*1024;
const dayMs=86_400_000;
type AccountDay={date:string;amount:string|null;sourceKey:string|null;observedAt:string|null};

export function githubScheduledProductProofMatches(organization:boolean,proof:string,connectionId:string,billingAccountKey:string,
  earliestDay?:string) {
  const receipt=githubScheduledProductReceiptSql(organization,'(productProof.value ->> 0)','(productProof.value ->> 1)',
    connectionId,billingAccountKey,"'9999-12-31T23:59:59.999Z'");
  const dates = earliestDay ? `substr((productProof.value ->> 0) ->> 3,1,10)>=${earliestDay} AND ` : '';
  return `(json_array_length(${proof}) BETWEEN 1 AND ${maxDays} AND NOT EXISTS (
    SELECT 1 FROM json_each(${proof}) productProof
    WHERE ${dates}((${receipt}) IS NOT (productProof.value ->> 2) OR (productProof.value ->> 2) IS NULL)))`;
}

export async function loadGitHubScheduledProducts(db:D1Database,connectionId:string,payer:string,resource:string,
  days:readonly AccountDay[],account:DailyCostAnomaly,cutoff:string):Promise<GitHubScheduledProducts|undefined> {
  const eligible=days.filter(day=>validGitHubCostAmount(day.amount) && !day.amount.startsWith('-'));
  if (!eligible.length || eligible.length>maxDays || eligible.at(-1)?.date!==account.date) return undefined;
  const organization=resource.startsWith('organization-id/');
  // Legacy organization login keys can contribute account money, but cannot identify a numeric product receipt.
  const requested=eligible.map(({date,sourceKey,observedAt,amount})=>{
    const start=date+'T00:00:00.000Z',end=new Date(Date.parse(start)+dayMs).toISOString();
    const verifiedKey=JSON.stringify([githubPersonalMeteredMetric,resource,'USD',start,end]);
    return [sourceKey===verifiedKey ? sourceKey : null,observedAt,amount];
  });
  const receipt=githubScheduledProductReceiptSql(organization,'(q.value ->> 0)','(q.value ->> 1)','?2','?3','?4','(q.value ->> 2)');
  const {results}=await db.prepare(`WITH matched AS MATERIALIZED (
      SELECT CAST(q.key AS INTEGER) AS position,(${receipt}) AS details FROM json_each(?1) q
    ), size AS (
      SELECT sum(length(CAST(details AS BLOB))) AS bytes,sum(json_array_length(details)) AS entries FROM matched
    ) SELECT position,details FROM matched CROSS JOIN size WHERE size.bytes<=${maxBytes} AND size.entries<=${maxEntries}
      ORDER BY position`).bind(JSON.stringify(requested),connectionId,payer,cutoff).all<{position:number;details:string|null}>();
  if (results.length!==eligible.length) return undefined;
  const proof:Array<[string,string,string]>=[];
  const products=results.map(({position,details},i)=>{
    const day=eligible[i]!;
    if (position!==i || !day.sourceKey || !day.observedAt || details===null) return null;
    const entries=readGitHubProductDetails(details,day.amount!);
    if (entries) proof.push([day.sourceKey,day.observedAt,details]);
    return entries && new Map(entries.map(product=>[product.id,product]));
  });
  const candidate=products.at(-1);
  if (!candidate || candidate.size>maxCandidates) return undefined;

  const previousDate=new Date(Date.parse(account.date)-dayMs).toISOString().slice(0,10);
  const previousIndex=eligible.findIndex(day=>day.date===previousDate);
  const assessments:GitHubScheduledProducts['assessments']=[];
  for (const {id,label,amount} of candidate.values()) {
    if (amount.startsWith('-')) continue;
    const samples=eligible.map(({date},index)=>({date,amount:products[index]?.get(id)?.amount ?? null}));
    const assessment=samples.every(row=>row.amount!==null && !row.amount.startsWith('-'))
      ? evaluateDailyCostAnomaly({date:account.date,currency:'USD',...account.thresholds,samples}) : null;
    const prior=samples[previousIndex]?.amount;
    const previousAmount=prior && !prior.startsWith('-') ? prior : null;
    assessments.push({id,label,amount,assessment:assessment?.kind==='unavailable' ? null : assessment,previousAmount,
      previousObservedAt:previousAmount!==null ? eligible[previousIndex]!.observedAt : null});
  }
  return assessments.length ? {receiptProof:JSON.stringify(proof),assessments} : undefined;
}
