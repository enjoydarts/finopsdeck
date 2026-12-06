import {fail,isHttpError,redirect} from '@sveltejs/kit';
import {z} from 'zod';
import {azureFocusLimits,type AzureFocusSource} from '$lib/server/azure-focus-format';
import {azureFocusPreviewFormLimit,confirmAzureFocusImport,createAzureFocusPreview,listAzureFocusImports,
  loadAzureFocusImport,undoAzureFocusImport} from '$lib/server/azure-focus-imports';
import {loadAzureFocusMonthComparison} from '$lib/server/azure-focus-month-comparison';
import {readForm} from '$lib/server/forms';
import {hasWorkspacePermission} from '$lib/server/workspace-permissions';
import type {Actions,PageServerLoad} from './$types';

function parseId(value:unknown) {
  const result = z.uuid().safeParse(value);
  return result.success ? result.data.toLowerCase() : undefined;
}

function batchUrl(id:string,url:URL) {
  const query = new URLSearchParams({batch:id});
  const before = parseId(url.searchParams.get('before'));
  if (before) query.set('before',before);
  return '/costs/imports/azure?' + query + '#azure-focus-batch';
}

async function readUtf8(file:File) {
  // Archive the original BOM and line endings so manifest sizes and downloads agree.
  return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await file.arrayBuffer());
}

export const load:PageServerLoad = async ({locals,url}) => {
  const {DB} = locals.env;
  const id = parseId(url.searchParams.get('batch'));
  const requested = url.searchParams.get('page') ?? '';
  const page = /^[1-9]\d{0,5}$/.test(requested) ? Number(requested) : 1;
  const [history,batch] = await Promise.all([
    listAzureFocusImports(DB,parseId(url.searchParams.get('before'))),id ? loadAzureFocusImport(DB,id,page) : null
  ]);
  const selected = batch?.batch;
  const comparisonOpen = selected?.active === true && url.searchParams.get('compare') === '1';
  const monthComparison = comparisonOpen ? await loadAzureFocusMonthComparison(DB,selected.id) : null;
  return {limits:azureFocusLimits,history,batch,comparisonOpen,monthComparison,
    canConsolidate:hasWorkspacePermission(locals.member?.role,'admin')};
};

export const actions:Actions = {
  preview:async ({locals,request,url}) => {
    if (!/^multipart\/form-data\s*;/i.test(request.headers.get('content-type') ?? '')) {
      return fail(415,{fileError:'badFile' as const});
    }
    let body:FormData;
    try {
      body = await readForm(request,locals.locale,azureFocusLimits.manifestBytes + azureFocusLimits.bytes + 32 * 1024);
    } catch (cause) {
      if (isHttpError(cause,413)) return fail(413,{fileError:'limit' as const});
      if (isHttpError(cause,400)) return fail(400,{fileError:'badFile' as const});
      throw cause;
    }
    const [manifest,...extraManifests] = body.getAll('manifest');
    const [complete,...extraDeclarations] = body.getAll('complete');
    const files = body.getAll('files');
    if (!(manifest instanceof File) || !manifest.size || extraManifests.length || complete !== 'on' || extraDeclarations.length ||
      !files.length || !files.every((file):file is File => file instanceof File && Boolean(file.size))) {
      return fail(400,{fileError:'badFile' as const});
    }
    if (files.length > azureFocusLimits.parts || manifest.size > azureFocusLimits.manifestBytes ||
      files.reduce((sum,file) => sum + file.size,0) > azureFocusLimits.bytes) {
      return fail(413,{fileError:'limit' as const});
    }
    let source:AzureFocusSource;
    try {
      source = {manifest:await readUtf8(manifest),parts:await Promise.all(files.map(async file => ({name:file.name,text:await readUtf8(file)})))};
    } catch {
      return fail(422,{fileError:'badFile' as const});
    }
    const result = await createAzureFocusPreview(locals.env.DB,locals.env.DATA_ENCRYPTION_KEY_V1,url.origin,source,new Date().toISOString());
    if (result.state === 'ready') return {preview:result.preview};
    if (result.state === 'invalid') return fail(result.issues.some(issue=>issue.code === 'limit') ? 413 : 422,{fileIssues:result.issues});
    return fail(result.state === 'limit' ? 413 : 409,{fileError:result.state});
  },
  confirm:async ({locals,request,url}) => {
    const form = await readForm(request,locals.locale,azureFocusPreviewFormLimit);
    const [token,...extras] = form.getAll('preview');
    if (typeof token !== 'string' || extras.length) return fail(400,{fileError:'badFile' as const});
    const result = await confirmAzureFocusImport(locals.env.DB,locals.env.DATA_ENCRYPTION_KEY_V1,url.origin,token,new Date().toISOString());
    if (result.state === 'saved') redirect(303,batchUrl(result.id,url));
    return fail(409,{fileError:result.state});
  },
  undo:async ({locals,request,url}) => {
    const form = await readForm(request,locals.locale);
    const [value,...extras] = form.getAll('batchId');
    const id = parseId(value);
    if (!id || extras.length) return fail(400,{fileError:'badFile' as const});
    if (!await undoAzureFocusImport(locals.env.DB,id,new Date().toISOString())) return fail(404,{fileError:'missing' as const});
    redirect(303,batchUrl(id,url));
  }
};
