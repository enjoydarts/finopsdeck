import {fail,isHttpError,redirect} from '@sveltejs/kit';
import {z} from 'zod';
import {readForm} from '$lib/server/forms';
import {invoiceFileFields,invoiceFileLimits,parseInvoiceFile} from '$lib/server/invoice-file-format';
import {confirmInvoiceImport,createInvoiceImportPreview,invoicePreviewFormLimit,listInvoiceImports,
  loadInvoiceImport,undoInvoiceImport} from '$lib/server/invoice-imports';
import type {Actions,PageServerLoad} from './$types';

function batchId(value:unknown) {
  const id = z.uuid().safeParse(value);
  return id.success ? id.data.toLowerCase() : undefined;
}

function detailUrl(id:string,url:URL) {
  const query = new URLSearchParams({batch:id});
  const before = batchId(url.searchParams.get('before'));
  if (before) query.set('before',before);
  return '/costs/imports?' + query + '#invoice-batch';
}

export const load:PageServerLoad = async ({locals,url}) => {
  const {DB} = locals.env;
  const id = batchId(url.searchParams.get('batch'));
  const [history,batch] = await Promise.all([
    listInvoiceImports(DB,batchId(url.searchParams.get('before'))),id ? loadInvoiceImport(DB,id) : null
  ]);
  return {limits:invoiceFileLimits,fields:invoiceFileFields,history,batch};
};

export const actions:Actions = {
  preview:async ({locals,request,url}) => {
    if (!/^multipart\/form-data\s*;/i.test(request.headers.get('content-type') ?? '')) {
      return fail(415,{fileError:'badFile' as const});
    }
    let body:FormData;
    try {
      body = await readForm(request,locals.locale,invoiceFileLimits.bytes + 8192);
    } catch (cause) {
      if (isHttpError(cause,413)) return fail(413,{fileError:'limit' as const});
      if (isHttpError(cause,400)) return fail(400,{fileError:'badFile' as const});
      throw cause;
    }
    const [format,...otherFormats] = body.getAll('format');
    const [file,...otherFiles] = body.getAll('file');
    if (otherFormats.length || otherFiles.length || (format !== 'csv' && format !== 'json') || !(file instanceof File)) {
      return fail(400,{fileError:'badFile' as const});
    }
    if (file.size > invoiceFileLimits.bytes) return fail(413,{fileError:'limit' as const});
    let text:string;
    try {
      text = new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());
    } catch {
      return fail(422,{fileError:'badFile' as const});
    }
    const parsed = parseInvoiceFile(format,text);
    if (parsed.state === 'invalid') return fail(parsed.issues.some(issue=>issue.code === 'limit') ? 413 : 422,{fileIssues:parsed.issues});
    const preview = await createInvoiceImportPreview(locals.env.DB,locals.env.DATA_ENCRYPTION_KEY_V1,url.origin,format,parsed.rows,new Date().toISOString());
    if (preview.state === 'conflict') return fail(409,{fileIssues:preview.issues});
    if (preview.state === 'limit') return fail(413,{fileError:'limit' as const});
    return {preview:preview.preview};
  },
  confirm:async ({locals,request,url}) => {
    const form = await readForm(request,locals.locale,invoicePreviewFormLimit);
    const [token,...extras] = form.getAll('preview');
    if (extras.length || typeof token !== 'string') return fail(400,{fileError:'badFile' as const});
    const result = await confirmInvoiceImport(locals.env.DB,locals.env.DATA_ENCRYPTION_KEY_V1,url.origin,token,new Date().toISOString());
    if (result.state === 'saved') redirect(303,detailUrl(result.id,url));
    if (result.state === 'conflict') return fail(409,result.issues.length ? {fileIssues:result.issues} : {fileError:'conflict' as const});
    return fail(409,{fileError:result.state});
  },
  undo:async ({locals,request,url}) => {
    const form = await readForm(request,locals.locale);
    const [value,...extras] = form.getAll('batchId');
    const id = batchId(value);
    if (extras.length || !id) return fail(400,{fileError:'badFile' as const});
    if (!await undoInvoiceImport(locals.env.DB,id,new Date().toISOString())) return fail(404,{fileError:'missing' as const});
    redirect(303,detailUrl(id,url));
  }
};
