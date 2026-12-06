import {z} from 'zod';
import {digestToken} from '../../../../../packages/core/src/security.ts';
import {azureFocusCostUsageExportLimits,azureFocusLimits,buildAzureFocusCostUsageExport,
  isAzureFocusPartName,type AzureFocusArchiveMetadata,type AzureFocusSource} from './azure-focus-format.ts';

const pageSize = 20;
// Confirmed imports cap the combined manifest, parts JSON and report at this size.
const archiveByteLimit = 1_800_000;
// At most twelve ASCII basenames and booleans fit in the projected confirmation evidence.
const reportPartsByteLimit = 4_096;
const uuid = z.uuid();
const exportParentPath = '/providers/microsoft.costmanagement/exports/';

export function readAzureCostUsageExportId(value:unknown) {
  const result = uuid.safeParse(value);
  return result.success ? result.data.toLowerCase() : null;
}

export function readAzureCostUsageExportIds(values:readonly unknown[]) {
  if (!values.length || values.length > azureFocusCostUsageExportLimits.archives) return null;
  const ids = new Set<string>();
  for (const value of values) {
    const id = readAzureCostUsageExportId(value);
    if (!id || ids.has(id)) return null;
    ids.add(id);
  }
  return [...ids];
}

type InvalidReason = 'selection'|'scope'|'duplicate_month'|'columns'|'value'|'unsafe_csv'|'limit'|'unavailable'|'archive';
const invalid = (reason:InvalidReason) => ({state:'invalid' as const,reason});

interface Candidate {
  id:string;
  resourceId:string;
  grain:'Daily'|'Monthly';
  periodStart:string;
  periodEnd:string;
  deliveredAt:string;
  rowCount:number;
}

const active = `b.undone_at IS NULL AND b.id=(
  SELECT latest.id FROM azure_focus_batches latest INDEXED BY azure_focus_delivery
  WHERE latest.scope_key=b.scope_key AND latest.undone_at IS NULL ORDER BY latest.delivered_at DESC LIMIT 1)`;
const manifest = `CASE WHEN typeof(b.source_manifest)='text'
  AND length(CAST(b.source_manifest AS BLOB))<=${azureFocusLimits.manifestBytes}
  THEN CASE WHEN json_valid(ltrim(b.source_manifest,char(65279))) THEN ltrim(b.source_manifest,char(65279)) END END`;
const fullResource = `lower((${manifest}) ->> '$.exportConfig.resourceId')`;
const grain = `(${manifest}) ->> '$.exportConfig.granularity'`;
const monthWindow = `periodStart=date(substr(periodStart,1,10),'start of month')||'T00:00:00Z'
  AND periodEnd=date(substr(periodStart,1,10),'start of month','+1 month','-1 day')||'T00:00:00Z'
  AND deliveredAt>=date(substr(periodStart,1,10),'start of month','+1 month','+5 days')||'T00:00:00.0000000Z'`;
const fullScope = `length(resourceId)>length(parent||'${exportParentPath}')
  AND substr(resourceId,1,length(parent||'${exportParentPath}'))=parent||'${exportParentPath}'
  AND grain IN ('Daily','Monthly')`;
const columns = `b.id,${fullResource} AS resourceId,b.resource_id AS parent,${grain} AS grain,
  b.period_start AS periodStart,b.period_end AS periodEnd,b.delivered_at AS deliveredAt,b.row_count AS rowCount`;
const candidateJson = `json_object('id',id,'resourceId',resourceId,'grain',grain,'periodStart',periodStart,'periodEnd',periodEnd,
  'deliveredAt',deliveredAt,'rowCount',rowCount)`;

export async function listAzureFocusCostUsageCandidates(db:D1Database,
  selection:{anchor?:string|null;before?:string|null;selected?:readonly unknown[]}) {
  const anchor = readAzureCostUsageExportId(selection.anchor);
  const before = readAzureCostUsageExportId(selection.before);
  const selected = readAzureCostUsageExportIds(selection.selected ?? []) ?? [];
  const empty = {anchor:null,anchorCandidate:null,previous:null,next:null,candidates:[] as Candidate[],selectedCandidates:[] as Candidate[]};
  if (selection.anchor && !anchor) return empty;

  const metadata = `SELECT ${columns},b.created_at FROM azure_focus_batches b WHERE ${active}`;
  const scope = anchor ? `AND (resourceId,grain)=(SELECT resourceId,grain FROM anchor)` : '';
  const key = '(created_at,id)';
  const boundary = `(COALESCE((SELECT created_at FROM cursor),'~'),COALESCE((SELECT id FROM cursor),'~'))`;
  const result = await db.prepare(`
    WITH cursor AS MATERIALIZED (SELECT created_at,id FROM azure_focus_batches WHERE id=?2),
    anchor AS MATERIALIZED (SELECT * FROM (${metadata} AND b.id=?1) WHERE ${monthWindow} AND ${fullScope}),
    eligible AS NOT MATERIALIZED (SELECT * FROM (${metadata}) WHERE ${monthWindow} AND ${fullScope} ${scope})
    SELECT (SELECT ${candidateJson} FROM anchor) AS anchorCandidate,
      (SELECT json_group_array(${candidateJson} ORDER BY created_at DESC,id DESC) FROM (
        SELECT * FROM eligible ${before ? `WHERE ${key}<${boundary}` : ''} ORDER BY created_at DESC,id DESC LIMIT ?3
      )) AS candidates,
      (SELECT json_group_array(${candidateJson}) FROM eligible
        WHERE id IN (SELECT value FROM json_each(?4))) AS selectedCandidates,
      CASE WHEN EXISTS(SELECT 1 FROM cursor) THEN COALESCE((
        SELECT id FROM eligible WHERE ${key}>=${boundary} ORDER BY created_at,id LIMIT 1 OFFSET ?5
      ),'') END AS previous
  `).bind(anchor,before,pageSize+1,JSON.stringify(selected),pageSize).first<{
    anchorCandidate:string|null;candidates:string;selectedCandidates:string;previous:string|null
  }>();
  if (!result || (anchor && !result.anchorCandidate)) return empty;
  const items:Candidate[] = JSON.parse(result.candidates);
  const candidates = items.slice(0,pageSize);
  return {anchor,anchorCandidate:result.anchorCandidate ? JSON.parse(result.anchorCandidate) as Candidate : null,
    candidates,selectedCandidates:JSON.parse(result.selectedCandidates) as Candidate[],previous:result.previous,
    next:items.length > pageSize ? candidates.at(-1)!.id : null};
}

interface Archive {
  id:string;
  parent:string;
  periodStart:string;
  periodEnd:string;
  deliveredAt:string;
  runId:string;
  rowCount:number;
  sourceHash:string;
  manifest:string;
  parts:string;
  reportParts:string|null;
  reportRowCount:number|null;
  billingAccountId:string|null;
}

type Confirmed = NonNullable<AzureFocusArchiveMetadata['confirmed']>;
type ProvenSource = {source:AzureFocusSource;confirmed?:Confirmed};

async function readProvenSource(archive:Archive):Promise<ProvenSource|null> {
  let stored:unknown;
  let reportParts:unknown;
  try {
    stored = JSON.parse(archive.parts);
    reportParts = archive.reportParts === null ? null : JSON.parse(archive.reportParts);
  } catch { return null; }
  if (!Array.isArray(stored) || !stored.length || stored.length > azureFocusLimits.parts) return null;
  const parts:AzureFocusSource['parts'] = [];
  const safety = new Map<string,boolean|undefined>();
  for (const part of stored) {
    if (!part || !isAzureFocusPartName(part.name) || typeof part.text !== 'string' || safety.has(part.name)) return null;
    if (part.csvSafe !== undefined && typeof part.csvSafe !== 'boolean') return null;
    safety.set(part.name,part.csvSafe);
    parts.push({name:part.name,text:part.text});
  }
  // Confirmation sealed the original upload order. Persistence adds the per-part CSV safety result.
  const source = {manifest:archive.manifest,parts};
  if (await digestToken(JSON.stringify(source)) !== archive.sourceHash) return null;
  if (reportParts === null) return {source};
  if (!Array.isArray(reportParts) || reportParts.length !== parts.length) return null;
  const confirmedParts:Confirmed['parts'][number][] = [];
  for (const part of reportParts) {
    if (!part || !isAzureFocusPartName(part.name) || !safety.has(part.name) || typeof part.csvSafe !== 'boolean') return null;
    const flag = safety.get(part.name);
    if (flag !== undefined && flag !== part.csvSafe) return null;
    safety.delete(part.name);
    confirmedParts.push({name:part.name,csvSafe:part.csvSafe});
  }
  const {billingAccountId} = archive;
  if (stored.some(part=>part.csvSafe === undefined) || billingAccountId === null || billingAccountId.trim() !== billingAccountId) {
    return {source};
  }
  return {source,confirmed:{billingAccountId,parts:confirmedParts}};
}

export async function loadAzureFocusCostUsageArchive(db:D1Database,input:readonly unknown[],anchorId?:string|null) {
  if (input.length > azureFocusCostUsageExportLimits.archives) return invalid('limit');
  const ids = readAzureCostUsageExportIds(input);
  const anchor = readAzureCostUsageExportId(anchorId);
  if (!ids || (anchorId != null && !anchor)) return invalid('selection');

  // Validate revision, scope and byte budgets in one snapshot before returning any source payload.
  const {results} = await db.prepare(`
    WITH requested AS MATERIALIZED (
      SELECT value AS id,1 AS selected FROM json_each(?1)
      UNION ALL SELECT ?2,0 WHERE ?2 IS NOT NULL
    ), metadata AS MATERIALIZED (
      SELECT ${columns},request.selected,
        typeof(b.source_manifest)='text' AND typeof(b.source_parts)='text' AS validStorage,
        length(CAST(b.source_manifest AS BLOB))>${azureFocusLimits.manifestBytes}
          OR length(CAST(b.source_manifest AS BLOB))+length(CAST(b.source_parts AS BLOB))>?3 AS exceedsBytes,
        b.scope_key=json_array(b.resource_id,b.period_start,b.period_end) AS validScopeKey
      FROM requested request CROSS JOIN azure_focus_batches b ON b.id=request.id WHERE ${active}
    ), status AS MATERIALIZED (
      SELECT CASE
        WHEN (SELECT count(*) FROM metadata)<>?4 THEN 'unavailable'
        WHEN EXISTS(SELECT 1 FROM metadata WHERE exceedsBytes)
          OR (SELECT sum(rowCount) FROM metadata WHERE selected)>?5 THEN 'limit'
        WHEN EXISTS(SELECT 1 FROM metadata WHERE NOT validStorage OR NOT validScopeKey OR resourceId IS NULL) THEN 'archive'
        WHEN EXISTS(SELECT 1 FROM metadata WHERE selected AND NOT COALESCE((${monthWindow}),0)) THEN 'selection'
        WHEN EXISTS(SELECT 1 FROM metadata WHERE NOT selected AND NOT COALESCE((${monthWindow}),0)) THEN 'unavailable'
        WHEN EXISTS(SELECT 1 FROM metadata WHERE NOT COALESCE((${fullScope}),0))
          OR (SELECT count(DISTINCT json_array(resourceId,grain)) FROM metadata)<>1 THEN 'scope'
        ELSE 'ready'
      END AS status
    )
    SELECT status.status,m.id,m.parent,m.periodStart,m.periodEnd,m.deliveredAt,m.rowCount,b.run_id AS runId,
      b.source_hash AS sourceHash,b.source_manifest AS manifest,b.source_parts AS parts,
      CASE WHEN json_type(b.report,'$.parts')='array'
        AND length(CAST(b.report -> '$.parts' AS BLOB))<=${reportPartsByteLimit}
        THEN b.report -> '$.parts' END AS reportParts,
      CASE WHEN json_type(b.report,'$.rows')='array' THEN json_array_length(b.report,'$.rows') END AS reportRowCount,
      CASE WHEN json_type(b.report,'$.rows')='array' AND json_array_length(b.report,'$.rows')=m.rowCount THEN
        CASE WHEN m.rowCount=0 THEN '' ELSE (
          SELECT CASE WHEN count(account)=m.rowCount AND min(lower(account))=max(lower(account))
            THEN b.report ->> '$.rows[0].billingAccountId' END FROM (
            SELECT CASE WHEN r.type='object' THEN CASE WHEN json_type(r.value,'$.billingAccountId')='text'
              THEN nullif(r.value ->> '$.billingAccountId','') END END AS account
            FROM json_each(b.report,'$.rows') r
          )
        ) END END AS billingAccountId
    FROM status LEFT JOIN metadata m ON status.status='ready' AND m.selected
    LEFT JOIN azure_focus_batches b ON b.id=m.id ORDER BY m.periodStart,m.id
  `).bind(JSON.stringify(ids),anchor,archiveByteLimit,ids.length+Number(Boolean(anchor)),azureFocusCostUsageExportLimits.rows)
    .all<{status:'ready'|'limit'|'scope'|'selection'|'unavailable'|'archive'} & Archive>();
  const status = results[0]?.status ?? 'unavailable';
  if (status !== 'ready') return invalid(status);
  const sources:AzureFocusSource[] = [];
  const expected:AzureFocusArchiveMetadata[] = [];
  for (const archive of results) {
    const {parent,periodStart,periodEnd,deliveredAt,runId,rowCount,reportRowCount} = archive;
    if (reportRowCount !== null && reportRowCount !== rowCount) return {...invalid('archive'),billingMonth:periodStart.slice(0,7)};
    const proven = await readProvenSource(archive);
    if (!proven) return invalid('archive');
    sources.push(proven.source);
    expected.push({scope:{resourceId:parent,periodStart,periodEnd},deliveredAt,runId,rowCount,confirmed:proven.confirmed});
  }
  return buildAzureFocusCostUsageExport(sources,expected);
}
