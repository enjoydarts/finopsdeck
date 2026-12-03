import {fail,isHttpError,redirect,type RequestEvent} from '@sveltejs/kit';
import {z} from 'zod';
import {gcpBillingLimits,type GcpBillingIssue,type GcpBillingSource} from './gcp-billing-format.ts';
import {gcpBillingPreviewFormLimit,type confirmGcpBillingImport,type listGcpBillingImports,
  type undoGcpBillingImport} from './gcp-billing-imports.ts';
import {readForm} from './forms.ts';

type UploadEvent = Pick<RequestEvent,'locals'|'request'|'url'>;
type PreviewResult<Preview> = {state:'ready';preview:Preview} | {state:'invalid';issues:GcpBillingIssue[]} |
  {state:'limit'|'unchanged'|'older'};

interface GcpBillingPageArchive<Detail,Preview> {
  list: typeof listGcpBillingImports;
  load: (db:D1Database,id:string,page:number) => Promise<Detail>;
  preview: (db:D1Database,key:string,origin:string,source:GcpBillingSource,now:string) => Promise<PreviewResult<Preview>>;
  confirm: typeof confirmGcpBillingImport;
  undo: typeof undoGcpBillingImport;
}

const destinations = {
  standard:{path:'/costs/imports/google-cloud',batchHeading:'gcp-billing-batch'},
  focus:{path:'/costs/imports/google-cloud/focus',batchHeading:'gcp-focus-batch'}
} as const;

function parseId(value:unknown) {
  const result = z.uuid().safeParse(value);
  return result.success ? result.data.toLowerCase() : undefined;
}

function readSingleText(form:FormData,name:string) {
  const [value,...extras] = form.getAll(name);
  return typeof value === 'string' && extras.length === 0 ? value : null;
}

async function readPart(file:File) {
  // Retain the BOM and original line endings for the source download.
  const text = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await file.arrayBuffer());
  return {name:file.name,text};
}

export function gcpBillingPage<Detail,Preview>(kind:keyof typeof destinations,archive:GcpBillingPageArchive<Detail,Preview>) {
  const {path,batchHeading} = destinations[kind];
  function batchUrl(id:string,url:URL) {
    const query = new URLSearchParams({batch:id});
    const before = parseId(url.searchParams.get('before'));
    if (before) query.set('before',before);
    return path + '?' + query + '#' + batchHeading;
  }

  const load = async ({locals,url}:Pick<RequestEvent,'locals'|'url'>) => {
    const {DB} = locals.env;
    const id = parseId(url.searchParams.get('batch'));
    const requested = url.searchParams.get('page') ?? '';
    const page = /^[1-9]\d{0,5}$/.test(requested) ? Number(requested) : 1;
    const [history,batch] = await Promise.all([
      archive.list(DB,parseId(url.searchParams.get('before'))),id ? archive.load(DB,id,page) : null
    ]);
    return {limits:gcpBillingLimits,history,batch};
  };

  const actions = {
    preview:async ({locals,request,url}:UploadEvent) => {
      if (!/^multipart\/form-data\s*;/i.test(request.headers.get('content-type') ?? '')) {
        return fail(415,{fileError:'badFile' as const});
      }
      let form:FormData;
      try {
        form = await readForm(request,locals.locale,gcpBillingLimits.bytes + 32 * 1024);
      } catch (cause) {
        if (isHttpError(cause,413)) return fail(413,{fileError:'limit' as const});
        if (isHttpError(cause,400)) return fail(400,{fileError:'badFile' as const});
        throw cause;
      }
      const accountId = readSingleText(form,'accountId');
      const invoiceMonth = readSingleText(form,'invoiceMonth');
      const expectedRows = readSingleText(form,'expectedRows');
      const capturedAt = readSingleText(form,'capturedAt');
      const files = form.getAll('files');
      if (!accountId || !invoiceMonth || !expectedRows || !capturedAt || readSingleText(form,'complete') !== 'on' ||
        !/^[1-9]\d{0,8}$/.test(expectedRows) || !files.length || !files.every((file):file is File => file instanceof File && Boolean(file.name))) {
        return fail(400,{fileError:'badFile' as const});
      }
      if (Number(expectedRows) > gcpBillingLimits.rows || files.length > gcpBillingLimits.parts ||
        files.reduce((sum,file) => sum + file.size,0) > gcpBillingLimits.bytes) {
        return fail(413,{fileError:'limit' as const});
      }
      let parts:GcpBillingSource['parts'];
      try {
        parts = await Promise.all(files.map(readPart));
      } catch {
        return fail(422,{fileError:'badFile' as const});
      }
      const {DB,DATA_ENCRYPTION_KEY_V1} = locals.env;
      const result = await archive.preview(DB,DATA_ENCRYPTION_KEY_V1,url.origin,
        {accountId,invoiceMonth,expectedRows:Number(expectedRows),capturedAt,parts},new Date().toISOString());
      if (result.state === 'ready') return {preview:result.preview};
      if (result.state === 'invalid') return fail(result.issues.some(issue => issue.code === 'limit') ? 413 : 422,{fileIssues:result.issues});
      return fail(result.state === 'limit' ? 413 : 409,{fileError:result.state});
    },
    confirm:async ({locals,request,url}:UploadEvent) => {
      const form = await readForm(request,locals.locale,gcpBillingPreviewFormLimit);
      const token = readSingleText(form,'preview');
      if (!token) return fail(400,{fileError:'badFile' as const});
      const {DB,DATA_ENCRYPTION_KEY_V1} = locals.env;
      const result = await archive.confirm(DB,DATA_ENCRYPTION_KEY_V1,url.origin,token,new Date().toISOString());
      if (result.state === 'saved') redirect(303,batchUrl(result.id,url));
      return fail(409,{fileError:result.state});
    },
    undo:async ({locals,request,url}:UploadEvent) => {
      const form = await readForm(request,locals.locale);
      const id = parseId(readSingleText(form,'batchId'));
      if (!id) return fail(400,{fileError:'badFile' as const});
      if (!await archive.undo(locals.env.DB,id,new Date().toISOString())) return fail(404,{fileError:'missing' as const});
      redirect(303,batchUrl(id,url));
    }
  };

  return {load,actions};
}
