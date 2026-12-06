import {error, fail, isHttpError, redirect} from '@sveltejs/kit';
import {z} from 'zod';
import {t} from '$lib/i18n';
import {readForm} from '$lib/server/forms';
import {focusCostUsageLimits} from '$lib/server/focus-cost-usage-format';
import {
  confirmFocusCostUsageImport, createFocusCostUsagePreview, focusCostUsagePreviewFormLimit,
  listFocusCostUsageImports, loadFocusCostUsageImport, undoFocusCostUsageImport
} from '$lib/server/focus-cost-usage-imports';
import {focusCostUsageCapabilities, type FocusCostUsageApplicability} from '$lib/server/focus-cost-usage-rules';
import {hasWorkspacePermission} from '$lib/server/workspace-permissions';
import type {Actions, PageServerLoad} from './$types';

const archivePath = '/costs/imports/focus/cost-usage';
const multipartLimit = focusCostUsageLimits.bytes + 8192;
const capabilityFields = new Set<string>(focusCostUsageCapabilities.map(key => 'applicability.' + key));

function readId(value: unknown) {
  const id = z.uuidv4().safeParse(value);
  return id.success ? id.data.toLowerCase() : undefined;
}

function seeBatch(id: string, url: URL): never {
  const query = new URLSearchParams({batch:id});
  const before = readId(url.searchParams.get('before'));
  if (before) query.set('before',before);
  redirect(303,archivePath + '?' + query + '#focus-cost-usage-batch');
}

function adminId(locals: App.Locals) {
  if (!locals.member || !hasWorkspacePermission(locals.member.role,'admin')) {
    error(403,t(locals.locale,'error.forbidden'));
  }
  return locals.member.id;
}

function readApplicability(form: FormData): FocusCostUsageApplicability | null {
  const applicability: FocusCostUsageApplicability = {};
  for (const key of focusCostUsageCapabilities) {
    const [value,...extra] = form.getAll('applicability.' + key);
    if (extra.length || (value !== undefined && value !== 'unknown' && value !== 'yes' && value !== 'no')) return null;
    if (value === 'yes' || value === 'no') applicability[key] = value === 'yes';
  }
  return applicability;
}

export const load: PageServerLoad = async ({locals,url}) => {
  const {DB} = locals.env;
  const id = readId(url.searchParams.get('batch'));
  const [history,batch] = await Promise.all([
    listFocusCostUsageImports(DB,readId(url.searchParams.get('before'))),
    id ? loadFocusCostUsageImport(DB,id) : null
  ]);
  return {history,batch,limits:focusCostUsageLimits,capabilities:focusCostUsageCapabilities,
    canManage:hasWorkspacePermission(locals.member?.role,'admin')};
};

export const actions: Actions = {
  preview: async ({locals,request,url}) => {
    const actorId = adminId(locals);
    if (!/^multipart\/form-data\s*;/i.test(request.headers.get('content-type') ?? '')) {
      return fail(415,{fileError:'badFile' as const});
    }
    let form: FormData;
    try {
      form = await readForm(request,locals.locale,multipartLimit);
    } catch (cause) {
      if (isHttpError(cause,413)) return fail(413,{fileError:'limit' as const});
      if (isHttpError(cause,400) || isHttpError(cause,415)) return fail(cause.status,{fileError:'badFile' as const});
      throw cause;
    }
    const [file,...extraFiles] = form.getAll('file');
    const [deliveredAt,...extraDeliveries] = form.getAll('deliveredAt');
    const [complete,...extraAttestations] = form.getAll('complete');
    if (!(file instanceof File) || !file.size || extraFiles.length || extraDeliveries.length ||
        complete !== 'on' || extraAttestations.length) {
      return fail(400,{fileError:'badFile' as const});
    }
    if (typeof deliveredAt !== 'string') return fail(422,{fileError:'delivery' as const});
    if (file.size > focusCostUsageLimits.bytes) return fail(413,{fileError:'limit' as const});
    if ([...form.keys()].some(key => key !== 'file' && key !== 'deliveredAt' && key !== 'complete' && !capabilityFields.has(key))) {
      return fail(400,{fileError:'applicability' as const});
    }
    const applicability = readApplicability(form);
    if (!applicability) return fail(400,{fileError:'applicability' as const});
    let source: string;
    try {
      // Preserve the BOM in storage and on download. The parser allows it at the start of the file.
      source = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await file.arrayBuffer());
    } catch {
      return fail(422,{fileError:'encoding' as const});
    }
    const {DB,DATA_ENCRYPTION_KEY_V1} = locals.env;
    const result = await createFocusCostUsagePreview(DB,DATA_ENCRYPTION_KEY_V1,{
      origin:url.origin,actorId,source,deliveredAt,applicability,now:new Date().toISOString()
    });
    if (result.state === 'ready') return {preview:result.preview};
    if (result.state === 'invalid') {
      return fail(result.issues.some(issue => issue.code === 'limit') ? 413 : 422,{fileIssues:result.issues});
    }
    const status = {limit:413,delivery:422,applicability:400,expired:409,conflict:409,older:409,undone:409,unchanged:409};
    return fail(status[result.state],{fileError:result.state});
  },
  confirm: async ({locals,request,url}) => {
    const actorId = adminId(locals);
    const form = await readForm(request,locals.locale,focusCostUsagePreviewFormLimit);
    const [token,...extra] = form.getAll('preview');
    if (typeof token !== 'string' || extra.length || [...form.keys()].some(key => key !== 'preview')) {
      return fail(400,{fileError:'badFile' as const});
    }
    const {DB,DATA_ENCRYPTION_KEY_V1} = locals.env;
    const result = await confirmFocusCostUsageImport(DB,DATA_ENCRYPTION_KEY_V1,{
      origin:url.origin,actorId,token,now:new Date().toISOString()
    });
    if (result.state === 'saved') seeBatch(result.id,url);
    return fail(409,{fileError:result.state});
  },
  undo: async ({locals,request,url}) => {
    adminId(locals);
    const form = await readForm(request,locals.locale,4096);
    const [value,...extra] = form.getAll('batchId');
    const id = readId(value);
    if (!id || extra.length || [...form.keys()].some(key => key !== 'batchId')) return fail(400,{fileError:'badFile' as const});
    if (!await undoFocusCostUsageImport(locals.env.DB,id,new Date().toISOString())) {
      return fail(404,{fileError:'missing' as const});
    }
    seeBatch(id,url);
  }
};
