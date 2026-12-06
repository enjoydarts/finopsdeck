import { contractAmounts, nextContractRenewal, type ContractSchedule, type ContractTerms } from '../../../../../packages/pricing/src/contract-schedule.ts';
import { findProvider } from '../../../../../packages/providers/src/catalog.ts';
import { activeContractLimit, paidContractLinkExists } from './contracts.ts';
import type { AttentionItem } from './dashboard-attention.ts';

interface RenewalScope {
  providerId?: string;
  connectionId?: string;
  projectId?: string;
  currency?: string;
  from?: string;
  to?: string;
  now: Date;
  limit: number;
}

type Schedule = ContractSchedule & {id: string};
type UpcomingRenewal = ContractTerms & {
  id: string;
  name: string;
  cadence: ContractSchedule['cadence'];
  providerId: string | null;
  renewal: string;
};

const dayMs = 86_400_000;

export async function loadScopedAttentionRenewals(db: D1Database, scope: RenewalScope): Promise<{
  items: AttentionItem[]; more: boolean; unavailable: boolean;
}> {
  const {now,limit} = scope;
  const today = now.toISOString().slice(0,10);
  const nextWeek = new Date(now.getTime() + 7 * dayMs).toISOString().slice(0,10);
  const from = scope.from && scope.from > today ? scope.from : today;
  const through = scope.to && scope.to < nextWeek ? scope.to : nextWeek;
  if (from > through) return {items:[],more:false,unavailable:false};

  // Only direct contract associations establish scope. A manual contract can match a project or currency
  // even when the workspace has only one connection.
  const filters = [
    ['p.provider_id',scope.providerId], ['c.connection_id',scope.connectionId],
    ['c.project_id',scope.projectId], ['c.currency',scope.currency]
  ].filter((entry): entry is [string,string] => entry[1] !== undefined);
  const predicate = filters.map(([column]) => `AND ${column} = ?`).join(' ');
  const params = filters.map(([,value]) => value);
  const eligible = `c.archived_at IS NULL AND p.provider_id IS NOT 'fixture' ${predicate}`;

  const {results:schedules} = await db.prepare(`SELECT c.id,c.cadence,c.starts_on AS startsOn,
      c.ends_on AS endsOn,c.first_renewal_on AS firstRenewalOn
    FROM fixed_contracts c LEFT JOIN connections p ON p.id = c.connection_id
    WHERE ${eligible} AND c.first_renewal_on <= ? AND (c.ends_on IS NULL OR c.ends_on > ?)
    ORDER BY c.name,c.id LIMIT ?`).bind(...params,through,from,activeContractLimit + 1).all<Schedule>();
  if (schedules.length > activeContractLimit) return {items:[],more:false,unavailable:true};

  const upcoming = schedules.flatMap(schedule => {
    const renewal = nextContractRenewal(schedule,from);
    return renewal && renewal <= through ? [{...schedule,renewal}] : [];
  });
  if (!upcoming.length) return {items:[],more:false,unavailable:false};

  // Recheck scope, schedule, and charge evidence together before limiting. A change since the first
  // read must not attach an old occurrence to new terms or display an already paid renewal.
  const occurrence = "r.value ->> '$.renewal'";
  const {results} = await db.prepare(`SELECT c.id,c.name,c.cadence,c.amount,c.currency,c.tax_treatment AS taxTreatment,
      c.tax_amount AS taxAmount,p.provider_id AS providerId,${occurrence} AS renewal
    FROM json_each(?) r CROSS JOIN fixed_contracts c ON c.id = r.value ->> '$.id'
    LEFT JOIN connections p ON p.id = c.connection_id
    WHERE ${eligible} AND c.cadence = r.value ->> '$.cadence' AND c.starts_on = r.value ->> '$.startsOn'
      AND c.ends_on IS r.value ->> '$.endsOn' AND c.first_renewal_on = r.value ->> '$.firstRenewalOn'
      AND NOT ${paidContractLinkExists('c.id',occurrence)}
    ORDER BY renewal,c.id LIMIT ?`).bind(JSON.stringify(upcoming),...params,limit + 1).all<UpcomingRenewal>();

  const items = results.slice(0,limit).map((row): AttentionItem => {
    const {payable} = contractAmounts(row,row.cadence);
    const provider = row.providerId ? findProvider(row.providerId) : undefined;
    return {id:'renewal:' + row.id,category:'renewal',severity:'warning',
      label:row.name.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,'').trim().slice(0,160),
      providerId:provider?.jobs.some(job => job.id === 'snapshot') ? provider.id : null,
      href:`/costs/contracts/${encodeURIComponent(row.id)}`,at:row.renewal,atKind:'date',
      ...(payable && {amount:{value:payable.amount,currency:payable.currency,unit:'money'}})};
  });
  return {items,more:results.length > limit,unavailable:false};
}
