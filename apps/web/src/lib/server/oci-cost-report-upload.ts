import { OciCostReportError, parseOciCostReport, type OciCostReportLine } from '../../../../../packages/providers/oci/cost-report.ts';
import { compareOciCostReports } from './oci-cost-report-comparison.ts';
import { readBoundedBody } from './request-body.ts';

export const ociCostReportUploadLimits = {files:16,csvBytes:256 * 1024,rows:1000};
const requestBytes = 320 * 1024;

async function readCsv(file: File, limit: number) {
  const prefix = new Uint8Array(await file.slice(0,2).arrayBuffer());
  const gzip = prefix[0] === 31 && prefix[1] === 139;
  const stream = gzip ? file.stream().pipeThrough(new DecompressionStream('gzip')) : file.stream();
  const bytes = await readBoundedBody({body:stream,headers:new Headers()},limit);
  return bytes && {size:bytes.byteLength,text:new TextDecoder('utf-8',{fatal:true}).decode(bytes)};
}

export async function compareUploadedOciReports(request: Request, now: string) {
  const contentType = request.headers.get('content-type') ?? '';
  if (!/^multipart\/form-data\s*;/i.test(contentType)) return {state:'bad_file' as const};
  let form: FormData;
  try {
    const bytes = await readBoundedBody(request,requestBytes);
    if (!bytes) return {state:'limit' as const};
    form = await new Response(bytes,{headers:{'content-type':contentType}}).formData();
  } catch {
    return {state:'bad_file' as const};
  }
  const previous = form.getAll('previous');
  const current = form.getAll('current');
  const files = [...previous,...current];
  if (files.length > ociCostReportUploadLimits.files) return {state:'limit' as const};
  if (!previous.length || !current.length || [...form.keys()].some(key => key !== 'previous' && key !== 'current')) {
    return {state:'bad_file' as const};
  }

  let availableBytes = ociCostReportUploadLimits.csvBytes;
  let availableRows = ociCostReportUploadLimits.rows;
  const previousLines: OciCostReportLine[] = [];
  const currentLines: OciCostReportLine[] = [];
  for (const [index,file] of files.entries()) {
    if (!(file instanceof File) || !file.size) return {state:'bad_file' as const};
    let csv: Awaited<ReturnType<typeof readCsv>>;
    try {
      csv = await readCsv(file,availableBytes);
    } catch {
      return {state:'bad_file' as const};
    }
    if (!csv || !availableRows) return {state:'limit' as const};
    availableBytes -= csv.size;
    try {
      const lines = parseOciCostReport(csv.text,availableRows);
      availableRows -= lines.length;
      (index < previous.length ? previousLines : currentLines).push(...lines);
    } catch (cause) {
      if (!(cause instanceof OciCostReportError)) throw cause;
      const fileNumber = index + 1;
      if (cause.code === 'limit') return {state:'limit' as const};
      if (cause.code === 'row') return {state:'row' as const,file:fileNumber,row:cause.row ?? 1};
      return {state:'schema' as const,file:fileNumber};
    }
  }
  return compareOciCostReports(previousLines,currentLines,now);
}
