import {fail,isHttpError,redirect} from '@sveltejs/kit';
import {z} from 'zod';
import {readForm} from '$lib/server/forms';
import {focusInvoiceLimits} from '$lib/server/focus-invoice-format';
import {focusInvoiceExportErrorStatus,focusInvoiceExportLimits,loadFocusInvoiceExport,
  readFocusInvoiceExportSelection} from '$lib/server/focus-invoice-export';
import {confirmFocusInvoiceImport,createFocusInvoicePreview,focusPreviewFormLimit,listFocusInvoiceImports,
  loadFocusInvoiceImport,undoFocusInvoiceImport} from '$lib/server/focus-invoice-imports';
import type {Actions,PageServerLoad} from './$types';

function parseId(input:unknown) {
  const id = z.uuid().safeParse(input);
  return id.success ? id.data.toLowerCase() : undefined;
}

function comparisonId(url:URL) {
  const [id,...extras] = url.searchParams.getAll('compareAws');
  return extras.length ? undefined : parseId(id);
}

function detailUrl(id:string,url:URL) {
  const query = new URLSearchParams({batch:id});
  const before = parseId(url.searchParams.get('before'));
  if (before) query.set('before',before);
  const compareAws = comparisonId(url);
  if (compareAws) query.set('compareAws',compareAws);
  return '/costs/imports/focus?' + query + '#focus-invoice-batch';
}

export const load:PageServerLoad = async ({locals,url}) => {
  const {DB} = locals.env;
  const id = parseId(url.searchParams.get('batch'));
  const [history,batch] = await Promise.all([
    listFocusInvoiceImports(DB,parseId(url.searchParams.get('before'))),id ? loadFocusInvoiceImport(DB,id) : null
  ]);
  const focusExportSelection = readFocusInvoiceExportSelection(url.searchParams.getAll('exportBatch')) ?? [];
  return {limits:focusInvoiceLimits,exportLimits:focusInvoiceExportLimits,history,batch,focusExportSelection,
    compareAws:comparisonId(url) ?? null};
};

export const actions:Actions = {
  prepareExport:async ({locals,request}) => {
    const form = await readForm(request,locals.locale,4096);
    const inputs = form.getAll('exportBatch');
    if (inputs.length > focusInvoiceExportLimits.batches) return fail(413,{focusExportError:'limit' as const});
    const selection = readFocusInvoiceExportSelection(inputs);
    if (!selection) return fail(400,{focusExportError:'selection' as const});
    const result = await loadFocusInvoiceExport(locals.env.DB,selection);
    if (result.state !== 'ready') {
      return fail(focusInvoiceExportErrorStatus(result.state),{focusExportError:result.state,focusExportSelection:selection});
    }
    const query = new URLSearchParams(result.summary.periods.map(({id})=>['batch',id]));
    return {focusExport:{href:'/costs/imports/focus/export?'+query,summary:result.summary},focusExportSelection:selection};
  },
  preview:async ({locals,request,url}) => {
    if (!/^multipart\/form-data\s*;/i.test(request.headers.get('content-type') ?? '')) {
      return fail(415,{fileError:'badFile' as const});
    }
    let body:FormData;
    try { body = await readForm(request,locals.locale,focusInvoiceLimits.bytes + 8192); }
    catch (cause) {
      if (isHttpError(cause,413)) return fail(413,{fileError:'limit' as const});
      if (isHttpError(cause,400)) return fail(400,{fileError:'badFile' as const});
      throw cause;
    }
    const [file,...extraFiles] = body.getAll('file');
    const [delivery,...extraDeliveries] = body.getAll('deliveredAt');
    const [complete,...extraDeclarations] = body.getAll('complete');
    if (!(file instanceof File) || extraFiles.length || extraDeliveries.length || complete !== 'on' || extraDeclarations.length) {
      return fail(400,{fileError:'badFile' as const});
    }
    if (typeof delivery !== 'string') return fail(400,{fileError:'delivery' as const});
    if (file.size > focusInvoiceLimits.bytes) return fail(413,{fileError:'limit' as const});
    let source:string;
    try {
      // Keep the byte order mark in the archived source while allowing it in the parser.
      source = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await file.arrayBuffer());
    } catch {
      return fail(422,{fileError:'badFile' as const});
    }
    const result = await createFocusInvoicePreview(locals.env.DB,locals.env.DATA_ENCRYPTION_KEY_V1,url.origin,source,delivery,new Date().toISOString());
    if (result.state === 'ready') return {preview:result.preview};
    if (result.state === 'invalid') return fail(result.issues.some(issue=>issue.code === 'limit') ? 413 : 422,{fileIssues:result.issues});
    return fail(result.state === 'limit' ? 413 : result.state === 'delivery' ? 422 : 409,{fileError:result.state});
  },
  confirm:async ({locals,request,url}) => {
    const form = await readForm(request,locals.locale,focusPreviewFormLimit);
    const [token,...extras] = form.getAll('preview');
    if (typeof token !== 'string' || extras.length) return fail(400,{fileError:'badFile' as const});
    const result = await confirmFocusInvoiceImport(locals.env.DB,locals.env.DATA_ENCRYPTION_KEY_V1,url.origin,token,new Date().toISOString());
    if (result.state === 'saved') redirect(303,detailUrl(result.id,url));
    return fail(409,{fileError:result.state});
  },
  undo:async ({locals,request,url}) => {
    const form = await readForm(request,locals.locale);
    const [value,...extras] = form.getAll('batchId');
    const id = parseId(value);
    if (!id || extras.length) return fail(400,{fileError:'badFile' as const});
    if (!await undoFocusInvoiceImport(locals.env.DB,id,new Date().toISOString())) return fail(404,{fileError:'missing' as const});
    redirect(303,detailUrl(id,url));
  }
};
