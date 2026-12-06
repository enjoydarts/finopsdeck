import type { NeonCycleBoundary } from './neon-compute-cycle-model.ts';
import type { NeonComputeQuote } from './neon-compute-quote.ts';
import type { NeonTransferQuote } from './neon-transfer-quote.ts';

const maxProjects = 50;
const maxAge = 2 * 3_600_000;
const validProjectId = /^[a-z0-9-]{1,60}$/;

type ProjectEvidence = {
  id:string; seenAt:string; inventoryAt:string|null; observedAt:string|null;
  periodStart:string|null; periodEnd:string|null; resetAt:string|null;
};

function canonicalInstant(value:unknown): value is string {
  if (typeof value !== 'string' || value.length !== 24) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export async function loadNeonComputeCycleBoundary(db:D1Database,connectionId:string,quote:NeonComputeQuote,now:Date) {
  if (quote.projects?.length !== quote.total?.projectCount) return null;
  return loadBoundary(db,connectionId,quote,now,'compute');
}

export function loadNeonTransferCycleBoundary(db:D1Database,connectionId:string,quote:NeonTransferQuote,now:Date) {
  return loadBoundary(db,connectionId,quote,now,'transfer');
}

async function loadBoundary(db:D1Database,connectionId:string,quote:NeonComputeQuote|NeonTransferQuote,now:Date,kind:'compute'|'transfer'):
  Promise<NeonCycleBoundary|null> {
  if (!Number.isFinite(now.getTime()) || quote.periodEnd !== null ||
    !canonicalInstant(quote.periodStart) || !canonicalInstant(quote.observedAt) || quote.periodStart > quote.observedAt ||
    !Array.isArray(quote.projects) || !quote.projects.length || quote.projects.length > maxProjects) return null;

  const expected = new Set<string>();
  for (const project of quote.projects) {
    if (typeof project?.id !== 'string' || !validProjectId.test(project.id)) return null;
    expected.add('project/' + project.id);
  }
  if (expected.size !== quote.projects.length) return null;

  const compute = kind === 'compute';
  const table = compute ? 'neon_organization_compute_quotes' : 'neon_organization_transfer_quotes';
  const eligibleQuote = compute ? 'q.cycle_eligible=1' : `NOT EXISTS (
    SELECT 1 FROM neon_free_compute_plans p WHERE p.connection_id=c.id AND p.generation=c.generation
      AND (p.last_confirmed_free_at>=q.requested_at
        OR (p.plan IN ('free','unconfirmed') AND p.scan_started_at>=q.requested_at))
  )`;
  const metricId = compute ? 'neon.billing_period_compute_unit_seconds' : 'neon.billing_period_data_transfer_bytes';
  const unit = compute ? 'compute_unit_seconds' : 'bytes';
  const {results} = await db.prepare(`
    WITH inventory AS MATERIALIZED (
      SELECT resource_id,seen_at FROM collection_resources WHERE connection_id=?1 ORDER BY resource_id LIMIT ?3
    )
    SELECT r.resource_id AS id,r.seen_at AS seenAt,c.resource_inventory_at AS inventoryAt,
      m.observed_at AS observedAt,m.period_start AS periodStart,m.period_end AS periodEnd,m.reset_at AS resetAt
    FROM connections c JOIN credentials k ON k.connection_id=c.id
    JOIN ${table} q ON q.connection_id=c.id AND q.generation=c.generation AND q.quote=?2 AND ${eligibleQuote}
    CROSS JOIN inventory r
    LEFT JOIN metric_current m ON m.connection_id=c.id AND m.resource_id=r.resource_id
      AND m.metric_id=?4 AND m.currency=''
      AND m.kind='period_total' AND m.unit=?5 AND m.source='api' AND m.quality='actual'
      AND m.coverage='resource' AND m.completeness='complete'
    WHERE c.id=?1 AND c.provider_id='neon' AND c.status<>'paused'
      AND (c.collection_cursor IS NULL OR c.collection_cursor NOT GLOB 'inventory:*')
  `).bind(connectionId,JSON.stringify(quote),maxProjects+1,metricId,unit).all<ProjectEvidence>();
  if (results.length !== expected.size) return null;

  const asOf = now.toISOString();
  const freshAfter = new Date(now.getTime()-maxAge).toISOString();
  let commonEnd:string|null = null;
  let evidenceAt = asOf;
  for (const {id,seenAt,inventoryAt,observedAt,periodStart,periodEnd,resetAt} of results) {
    // The last inventory page stamps the watermark. Earlier pages have their own timestamps,
    // and a failed later scan may already have overwritten some rows beyond that watermark.
    if (!expected.has(id) || !canonicalInstant(seenAt) || !canonicalInstant(inventoryAt) || !canonicalInstant(observedAt) ||
      seenAt < quote.observedAt || seenAt < freshAfter || seenAt > inventoryAt || inventoryAt > observedAt || observedAt > asOf ||
      periodStart !== quote.periodStart || !canonicalInstant(periodEnd) || periodEnd <= asOf || resetAt !== periodEnd ||
      (commonEnd !== null && periodEnd !== commonEnd)) return null;
    commonEnd = periodEnd;
    if (observedAt < evidenceAt) evidenceAt = observedAt;
  }
  return commonEnd === null ? null : {periodStart:quote.periodStart,periodEnd:commonEnd,evidenceAt};
}
