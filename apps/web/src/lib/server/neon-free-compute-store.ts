import type { CollectionPage } from '../../../../../packages/plugin-sdk/src/index.ts';
import { neonFreeBoundaryTime } from './neon-free-compute-model.ts';

type Plan = NonNullable<CollectionPage['neonFreeComputePlan']>;
type Project = NonNullable<CollectionPage['neonFreeComputeProjects']>[number];
type Job = {connectionId:string;generation:number;leaseToken:string;observedAt:string};
type Sample = {observedAt:string;usedCuSeconds:string};
type Receipt = NonNullable<Project['reading']> & {observedAt:string};
export type NeonFreeComputeEvidence = {
  plan:Plan;inventoryComplete:boolean;inventoryAt:string|null;page:number;total:number;hasNext:boolean;
  rows:{resourceId:string;name:string;receipt:Receipt|null;samples:Sample[]}[];
};

const maxAge = 2 * 3_600_000;

function instant(value:unknown): value is string {
  return typeof value==='string' && value.length===24 && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString()===value;
}

function counter(value:unknown):value is string {
  return typeof value==='string' && value.length<=240 && /^(0|[1-9]\d*)$/.test(value);
}

function validatedReading({observedAt,reading}:Project): Project['reading'] {
  if (!reading || (reading.subscription!=='free_v2' && reading.subscription!=='free_v3') ||
    !counter(reading.usedCuSeconds) || (reading.configuredLimitCuSeconds!==null && !counter(reading.configuredLimitCuSeconds))) return null;
  const observed = Date.parse(observedAt);
  return neonFreeBoundaryTime(reading.periodStart)<=observed && observed<neonFreeBoundaryTime(reading.periodEnd) ? reading : null;
}

const leaseScope = `c.id=?1 AND c.generation=?2 AND c.lease_token=?3 AND c.provider_id='neon'
  AND c.status<>'paused' AND c.lease_until>unixepoch('subsec')*1000
  AND EXISTS (SELECT 1 FROM credentials k WHERE k.connection_id=c.id)`;

export function neonFreeComputeWrites(db:D1Database,job:Job,scanStartedAt:string,
  page:Pick<CollectionPage,'neonFreeComputePlan'|'neonFreeComputeProjects'>):D1PreparedStatement[] {
  const writes:D1PreparedStatement[] = [];
  if (!instant(scanStartedAt)) return writes;
  const scope = [job.connectionId,job.generation,job.leaseToken,scanStartedAt] as const;
  if (page.neonFreeComputePlan!==undefined) {
    writes.push(db.prepare(`
      INSERT INTO neon_free_compute_plans AS old (connection_id,generation,scan_started_at,plan,last_confirmed_free_at)
      SELECT c.id,c.generation,?4,?5,CASE WHEN ?5='free' THEN ?4 END FROM connections c WHERE ${leaseScope} AND c.collection_cursor IS NULL
      ON CONFLICT(connection_id) DO UPDATE SET generation=excluded.generation,
        scan_started_at=excluded.scan_started_at,plan=excluded.plan,
        last_confirmed_free_at=CASE WHEN excluded.generation<>old.generation OR excluded.plan='free'
          THEN excluded.last_confirmed_free_at ELSE old.last_confirmed_free_at END
      WHERE excluded.generation<>old.generation OR excluded.scan_started_at>old.scan_started_at
    `).bind(...scope,page.neonFreeComputePlan));
  }

  const projects = (page.neonFreeComputeProjects ?? []).flatMap(project=>{
    if (!/^project\/[a-z0-9-]{1,60}$/.test(project.resourceId) || !instant(project.observedAt) ||
        project.observedAt<scanStartedAt) return [];
    const reading = validatedReading(project);
    const samples = reading ? [{observedAt:project.observedAt,usedCuSeconds:reading.usedCuSeconds}] : [];
    return [{resourceId:project.resourceId,observedAt:project.observedAt,reading,samples}];
  });
  if (projects.length) {
    // Compare unsigned integer strings by length and then lexicographically, preserving exact large values.
    // The UPSERT updates each receipt and its eight daily samples together, including withdrawal tombstones.
    writes.push(db.prepare(`
      INSERT INTO neon_free_compute_projects AS old (connection_id,resource_id,generation,scan_started_at,observed_at,
        subscription,period_start,period_end,used_cu_seconds,configured_limit_cu_seconds,samples)
      SELECT c.id,r.resource_id,c.generation,?4,j.value->>'$.observedAt',j.value->>'$.reading.subscription',
        j.value->>'$.reading.periodStart',j.value->>'$.reading.periodEnd',j.value->>'$.reading.usedCuSeconds',
        j.value->>'$.reading.configuredLimitCuSeconds',j.value->'$.samples'
      FROM connections c JOIN neon_free_compute_plans p ON p.connection_id=c.id AND p.generation=c.generation
      CROSS JOIN json_each(?5) j CROSS JOIN collection_resources r
      WHERE ${leaseScope} AND p.scan_started_at=?4 AND p.plan='free'
        AND r.connection_id=c.id AND r.resource_id=(j.value->>'$.resourceId')
        AND r.seen_at BETWEEN p.scan_started_at AND (j.value->>'$.observedAt')
      ON CONFLICT(connection_id,resource_id) DO UPDATE SET generation=excluded.generation,scan_started_at=excluded.scan_started_at,
        observed_at=excluded.observed_at,subscription=excluded.subscription,period_start=excluded.period_start,
        period_end=excluded.period_end,used_cu_seconds=excluded.used_cu_seconds,configured_limit_cu_seconds=excluded.configured_limit_cu_seconds,
        samples=CASE WHEN old.generation<>excluded.generation OR excluded.subscription IS NULL
          OR old.subscription IS NOT excluded.subscription OR old.period_start IS NOT excluded.period_start
          OR old.period_end IS NOT excluded.period_end OR old.configured_limit_cu_seconds IS NOT excluded.configured_limit_cu_seconds
          OR (length(excluded.used_cu_seconds),excluded.used_cu_seconds)<(length(old.used_cu_seconds),old.used_cu_seconds)
          THEN excluded.samples
          ELSE json_insert(CASE WHEN substr(old.observed_at,1,10)=substr(excluded.observed_at,1,10) THEN json_remove(old.samples,'$[#-1]')
            WHEN json_array_length(old.samples)=8 THEN json_remove(old.samples,'$[0]') ELSE old.samples END,
            '$[#]',json_extract(excluded.samples,'$[0]')) END
      WHERE excluded.generation<>old.generation OR excluded.observed_at>old.observed_at
        OR (excluded.observed_at=old.observed_at AND excluded.subscription IS NULL AND old.subscription IS NOT NULL)
    `).bind(...scope,JSON.stringify(projects)));
  }
  return writes;
}

export async function readNeonFreePlanForScan(db:D1Database,connectionId:string,scanStartedAt:string):Promise<Plan> {
  const scope = await db.prepare(`SELECT p.plan FROM connections c JOIN credentials k ON k.connection_id=c.id
    JOIN neon_free_compute_plans p ON p.connection_id=c.id AND p.generation=c.generation AND p.scan_started_at=?2
    WHERE c.id=?1 AND c.provider_id='neon' AND c.status<>'paused'`).bind(connectionId,scanStartedAt).first<{plan:Plan}>();
  return scope?.plan ?? 'unconfirmed';
}

type EvidenceRow = {
  plan:Plan|null;inventoryComplete:number;inventoryAt:string|null;total:number;resourceId:string|null;name:string|null;
  observedAt:string|null;subscription:Receipt['subscription']|null;periodStart:string|null;periodEnd:string|null;
  usedCuSeconds:string|null;configuredLimitCuSeconds:string|null;samples:string|null;
};

export async function loadNeonFreeComputeEvidence(db:D1Database,connectionId:string,now:Date,page:number,limit:number):
  Promise<NeonFreeComputeEvidence> {
  page = Number.isSafeInteger(page) && page>=1 ? page : 1;
  limit = Number.isSafeInteger(limit) && limit>=1 ? Math.min(limit,100) : 50;
  const empty:NeonFreeComputeEvidence = {plan:'unconfirmed',inventoryComplete:false,inventoryAt:null,page,total:0,hasNext:false,rows:[]};
  if (!Number.isFinite(now.getTime())) return empty;
  const {results} = await db.prepare(`
    WITH scope AS MATERIALIZED (
      SELECT c.id,c.generation,p.scan_started_at,
        CASE WHEN p.scan_started_at BETWEEN ?2 AND ?3 THEN p.plan ELSE 'unconfirmed' END AS plan,
        c.resource_inventory_at AS inventoryAt,
        COALESCE(p.plan='free' AND p.scan_started_at BETWEEN ?2 AND ?3 AND c.resource_inventory_at BETWEEN p.scan_started_at AND ?3
          AND c.collection_cursor IS NULL AND c.collection_started_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM collection_resources r INDEXED BY neon_project_inventory_by_scan WHERE r.connection_id=c.id AND r.resource_id GLOB 'project/*'
            AND r.seen_at<p.scan_started_at)
          AND NOT EXISTS (SELECT 1 FROM collection_resources r INDEXED BY neon_project_inventory_by_scan WHERE r.connection_id=c.id AND r.resource_id GLOB 'project/*'
            AND r.seen_at>c.resource_inventory_at),0) AS inventoryComplete
      FROM connections c JOIN credentials k ON k.connection_id=c.id
      LEFT JOIN neon_free_compute_plans p ON p.connection_id=c.id AND p.generation=c.generation
      WHERE c.id=?1 AND c.provider_id='neon' AND c.status<>'paused'
    ), inventory_page AS MATERIALIZED (
      SELECT r.resource_id,r.name FROM collection_resources r INDEXED BY collection_resources_by_name
      WHERE r.connection_id=?1 AND (SELECT inventoryComplete FROM scope) AND r.resource_id GLOB 'project/*'
      ORDER BY r.name COLLATE NOCASE,r.resource_id LIMIT ?4 OFFSET ?5
    ), inventory_count AS MATERIALIZED (
      SELECT CASE WHEN (SELECT inventoryComplete FROM scope) THEN (SELECT count(*) FROM collection_resources r
        WHERE r.connection_id=?1 AND r.resource_id GLOB 'project/*') ELSE 0 END AS total
    )
    SELECT s.plan,s.inventoryComplete,s.inventoryAt,n.total,
      r.resource_id AS resourceId,r.name,d.observed_at AS observedAt,d.subscription,d.period_start AS periodStart,
      d.period_end AS periodEnd,d.used_cu_seconds AS usedCuSeconds,d.configured_limit_cu_seconds AS configuredLimitCuSeconds,d.samples
    FROM scope s CROSS JOIN inventory_count n LEFT JOIN inventory_page r ON TRUE
    LEFT JOIN neon_free_compute_projects d ON d.connection_id=s.id AND d.resource_id=r.resource_id
      AND d.generation=s.generation AND d.scan_started_at=s.scan_started_at AND d.subscription IS NOT NULL
      AND d.observed_at BETWEEN s.inventoryAt AND ?3
      AND substr(d.period_end,1,length(d.period_end)-1)>substr(?3,1,23)
    ORDER BY r.name COLLATE NOCASE,r.resource_id
  `).bind(connectionId,new Date(now.getTime()-maxAge).toISOString(),now.toISOString(),limit,
    Math.min((page-1)*limit,Number.MAX_SAFE_INTEGER)).all<EvidenceRow>();
  const summary = results[0];
  if (!summary) return empty;
  const rows = results.flatMap(r=>{
    if (r.resourceId===null || r.name===null) return [];
    const receipt = r.subscription && r.observedAt && r.periodStart && r.periodEnd && r.usedCuSeconds!==null
      ? {subscription:r.subscription,observedAt:r.observedAt,periodStart:r.periodStart,periodEnd:r.periodEnd,
        usedCuSeconds:r.usedCuSeconds,configuredLimitCuSeconds:r.configuredLimitCuSeconds} : null;
    return [{resourceId:r.resourceId,name:r.name,receipt,samples:receipt && r.samples ? JSON.parse(r.samples) as Sample[] : []}];
  });
  return {plan:summary.plan ?? 'unconfirmed',inventoryComplete:!!summary.inventoryComplete,inventoryAt:summary.inventoryAt,
    page,total:summary.total,hasNext:page*limit<summary.total,rows};
}
