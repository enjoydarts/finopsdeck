import type { CollectionPage } from '../../../../../packages/plugin-sdk/src/index.ts';

type Plan = NonNullable<CollectionPage['neonFreeComputePlan']>;
type Project = NonNullable<CollectionPage['neonFreeStorageProjects']>[number];
type Reading = NonNullable<Project['reading']>;
type Sample = {observedAt:string;usedBytes:string};
type Job = {connectionId:string;generation:number;leaseToken:string;observedAt:string};

export type NeonFreeStorageEvidence = {
  plan:Plan;inventoryComplete:boolean;inventoryAt:string|null;page:number;total:number;hasNext:boolean;
  rows:{resourceId:string;name:string;receipt:(Reading & {observedAt:string})|null;samples:Sample[]}[];
  organization:{usedBytes:string;projectCount:number;observedAt:string}|null;
};

function instant(value:unknown):value is string {
  return typeof value==='string' && value.length===24 && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString()===value;
}

function bytes(value:unknown):value is string {
  return typeof value==='string' && value.length<=240 && /^(0|[1-9]\d*)$/.test(value);
}

function boundedName(value:unknown):value is string {
  return typeof value==='string' && value.trim().length>0 && value.length<=256;
}

function validReading(value:Project['reading']):Project['reading'] {
  if (!value || !bytes(value.usedBytes) || !Array.isArray(value.branches) ||
    !value.branches.length || value.branches.length>100) return null;
  const branches:Reading['branches'][number][]=[];
  const ids=new Set<string>();
  let total=0n;
  for (const branch of value.branches) {
    if (!branch || !boundedName(branch.id) || !boundedName(branch.name) || !bytes(branch.logicalBytes) || ids.has(branch.id)) return null;
    ids.add(branch.id);
    total+=BigInt(branch.logicalBytes);
    branches.push({id:branch.id,name:branch.name,logicalBytes:branch.logicalBytes});
  }
  return total.toString()===value.usedBytes ? {usedBytes:value.usedBytes,branches} : null;
}

const leaseScope = `c.id=?1 AND c.generation=?2 AND c.lease_token=?3 AND c.provider_id='neon'
  AND c.status<>'paused' AND c.lease_until>unixepoch('subsec')*1000
  AND EXISTS (SELECT 1 FROM credentials k WHERE k.connection_id=c.id)`;

// The plan write precedes these statements in the same collector batch.
export function neonFreeStorageWrites(db:D1Database,job:Job,scanStartedAt:string,
  page:Pick<CollectionPage,'neonFreeComputePlan'|'neonFreeStorageOrgScope'|'neonFreeStorageProjects'>):D1PreparedStatement[] {
  const writes:D1PreparedStatement[]=[];
  if (!instant(scanStartedAt)) return writes;
  const scope=[job.connectionId,job.generation,job.leaseToken,scanStartedAt] as const;
  if (page.neonFreeStorageOrgScope===true && page.neonFreeComputePlan==='free') {
    writes.push(db.prepare(`UPDATE neon_free_compute_plans SET storage_org_scan_at=?4
      WHERE connection_id=?1 AND generation=?2 AND scan_started_at=?4 AND plan='free'
        AND EXISTS (SELECT 1 FROM connections c WHERE ${leaseScope} AND c.collection_cursor IS NULL)`).bind(...scope));
  }
  const projects=(page.neonFreeStorageProjects ?? []).flatMap(project=>{
    if (!/^project\/[a-z0-9-]{1,60}$/.test(project.resourceId) || !instant(project.observedAt) ||
        project.observedAt<scanStartedAt) return [];
    const reading=validReading(project.reading);
    const samples=reading ? [{observedAt:project.observedAt,usedBytes:reading.usedBytes}] : [];
    return [{resourceId:project.resourceId,observedAt:project.observedAt,reading,samples}];
  });
  if (projects.length) {
    writes.push(db.prepare(`
      INSERT INTO neon_free_storage_projects AS old(connection_id,resource_id,generation,scan_started_at,observed_at,
        used_bytes,branches,samples)
      SELECT c.id,r.resource_id,c.generation,?4,j.value->>'$.observedAt',j.value->>'$.reading.usedBytes',
        j.value->'$.reading.branches',j.value->'$.samples'
      FROM connections c JOIN neon_free_compute_plans p ON p.connection_id=c.id AND p.generation=c.generation
      CROSS JOIN json_each(?5) j CROSS JOIN collection_resources r
      WHERE ${leaseScope} AND p.plan='free' AND p.scan_started_at=?4
        AND r.connection_id=c.id AND r.resource_id=(j.value->>'$.resourceId')
        AND r.seen_at BETWEEN p.scan_started_at AND (j.value->>'$.observedAt')
      ON CONFLICT(connection_id,resource_id) DO UPDATE SET generation=excluded.generation,scan_started_at=excluded.scan_started_at,
        observed_at=excluded.observed_at,used_bytes=excluded.used_bytes,branches=excluded.branches,
        samples=CASE WHEN old.generation<>excluded.generation OR excluded.used_bytes IS NULL OR old.used_bytes IS NULL
          THEN excluded.samples
          ELSE json_insert(CASE WHEN substr(old.observed_at,1,10)=substr(excluded.observed_at,1,10) THEN json_remove(old.samples,'$[#-1]')
            WHEN json_array_length(old.samples)=8 THEN json_remove(old.samples,'$[0]') ELSE old.samples END,
            '$[#]',json_extract(excluded.samples,'$[0]')) END
      WHERE old.generation<>excluded.generation OR excluded.observed_at>old.observed_at
        OR (excluded.observed_at=old.observed_at AND excluded.used_bytes IS NULL AND old.used_bytes IS NOT NULL)
    `).bind(...scope,JSON.stringify(projects)));
  }
  return writes;
}

type EvidenceRow = {
  plan:Plan|null;inventoryComplete:number;inventoryAt:string|null;total:number;members:string|null;
  resourceId:string|null;name:string|null;observedAt:string|null;usedBytes:string|null;branches:string|null;samples:string|null;
};

const currentReceipt = `d.connection_id=s.id AND d.resource_id=r.resource_id AND d.generation=s.generation
  AND d.scan_started_at=s.scan_started_at AND d.used_bytes IS NOT NULL AND d.observed_at BETWEEN s.inventoryAt AND ?3`;

export async function loadNeonFreeStorageEvidence(db:D1Database,connectionId:string,now:Date,page:number,limit:number):
  Promise<NeonFreeStorageEvidence> {
  page=Number.isSafeInteger(page) && page>=1 ? page : 1;
  limit=Number.isSafeInteger(limit) && limit>=1 ? Math.min(limit,100) : 50;
  const empty:NeonFreeStorageEvidence={plan:'unconfirmed',inventoryComplete:false,inventoryAt:null,page,total:0,
    hasNext:false,rows:[],organization:null};
  if (!Number.isFinite(now.getTime())) return empty;
  const {results}=await db.prepare(`
    WITH scope AS MATERIALIZED (
      SELECT c.id,c.generation,p.scan_started_at,c.resource_inventory_at AS inventoryAt,
        p.storage_org_scan_at=p.scan_started_at AS organizationScoped,
        CASE WHEN p.scan_started_at BETWEEN ?2 AND ?3 THEN p.plan ELSE 'unconfirmed' END AS plan,
        COALESCE(p.plan='free' AND p.scan_started_at BETWEEN ?2 AND ?3 AND c.resource_inventory_at BETWEEN p.scan_started_at AND ?3
          AND c.collection_cursor IS NULL AND c.collection_started_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM collection_resources r INDEXED BY neon_project_inventory_by_scan
            WHERE r.connection_id=c.id AND r.resource_id GLOB 'project/*' AND r.seen_at<p.scan_started_at)
          AND NOT EXISTS (SELECT 1 FROM collection_resources r INDEXED BY neon_project_inventory_by_scan
            WHERE r.connection_id=c.id AND r.resource_id GLOB 'project/*' AND r.seen_at>c.resource_inventory_at),0) AS inventoryComplete
      FROM connections c JOIN credentials k ON k.connection_id=c.id
      LEFT JOIN neon_free_compute_plans p ON p.connection_id=c.id AND p.generation=c.generation
      WHERE c.id=?1 AND c.provider_id='neon' AND c.status<>'paused'
    ), inventory_count AS MATERIALIZED (
      SELECT CASE WHEN (SELECT inventoryComplete FROM scope) THEN
        (SELECT count(*) FROM collection_resources WHERE connection_id=?1 AND resource_id GLOB 'project/*')
        ELSE 0 END AS total
    ), inventory_page AS MATERIALIZED (
      SELECT r.resource_id,r.name FROM collection_resources r INDEXED BY collection_resources_by_name
      WHERE (SELECT inventoryComplete FROM scope) AND r.connection_id=?1 AND r.resource_id GLOB 'project/*'
      ORDER BY r.name COLLATE NOCASE,r.resource_id LIMIT ?4 OFFSET ?5
    )
    SELECT 0 AS detail,s.plan,s.inventoryComplete,s.inventoryAt,n.total,
      CASE WHEN s.organizationScoped AND n.total BETWEEN 1 AND 100 THEN
        (SELECT json_group_array(json_array(d.observed_at,d.used_bytes))
          FROM collection_resources r JOIN neon_free_storage_projects d ON ${currentReceipt}
          WHERE r.connection_id=s.id AND r.resource_id GLOB 'project/*') END AS members,
      NULL AS resourceId,NULL AS name,NULL AS observedAt,NULL AS usedBytes,NULL AS branches,NULL AS samples
    FROM scope s CROSS JOIN inventory_count n
    UNION ALL
    SELECT 1,NULL,NULL,NULL,NULL,NULL,r.resource_id,r.name,d.observed_at,d.used_bytes,d.branches,d.samples
    FROM scope s CROSS JOIN inventory_page r LEFT JOIN neon_free_storage_projects d ON ${currentReceipt}
    ORDER BY detail,name COLLATE NOCASE,resourceId
  `).bind(connectionId,new Date(now.getTime()-2*3_600_000).toISOString(),now.toISOString(),limit,
    Math.min((page-1)*limit,Number.MAX_SAFE_INTEGER)).all<EvidenceRow>();
  const [summary,...detail]=results;
  if (!summary) return empty;
  const rows=detail.map(row=>{
    const receipt=row.usedBytes!==null && row.observedAt && row.branches
      ? {observedAt:row.observedAt,usedBytes:row.usedBytes,branches:JSON.parse(row.branches) as Reading['branches']} : null;
    return {resourceId:row.resourceId!,name:row.name!,receipt,samples:receipt && row.samples ? JSON.parse(row.samples) as Sample[] : []};
  });
  let organization:NeonFreeStorageEvidence['organization']=null;
  const members=summary.members ? JSON.parse(summary.members) as [string,string][] : [];
  if (members.length && members.length===summary.total) {
    // The total covers different detail reads. Its freshness is bounded by the oldest contributor.
    const usedBytes=members.reduce((total,[,value])=>total+BigInt(value),0n).toString();
    const observedAt=members.reduce((oldest,[stamp])=>stamp<oldest ? stamp : oldest,members[0]![0]);
    organization={usedBytes,observedAt,projectCount:members.length};
  }
  return {plan:summary.plan ?? 'unconfirmed',inventoryComplete:!!summary.inventoryComplete,inventoryAt:summary.inventoryAt,
    page,total:summary.total,hasNext:page*limit<summary.total,rows,organization};
}
