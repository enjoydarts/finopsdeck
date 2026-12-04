import {fail,isHttpError,redirect} from '@sveltejs/kit';
import {z} from 'zod';
import {sessionCookie} from '$lib/server/auth';
import {readForm} from '$lib/server/forms';
import {vercelUsageLimits as limits} from '$lib/server/vercel-cli-usage-format';
import {confirmVercelUsage,createVercelUsagePreview,listVercelUsage,loadVercelUsage,undoVercelUsage,
  vercelPreviewFormLimit,type VercelUsageView} from '$lib/server/vercel-cli-usage-imports';
import type {Actions,PageServerLoad} from './$types';

function parseId(value:unknown) {
  const result = z.uuid().safeParse(value);
  return result.success ? result.data.toLowerCase() : undefined;
}

function field(body:FormData,name:string) {
  const [value,...extras] = body.getAll(name);
  return typeof value === 'string' && !extras.length ? value : null;
}

function batchUrl(id:string,url:URL) {
  const query = new URLSearchParams({batch:id});
  const before = parseId(url.searchParams.get('before'));
  if (before) query.set('before',before);
  return '/costs/imports/vercel?' + query + '#vercel-usage-batch';
}

export const load:PageServerLoad = async ({locals,url}) => {
  const {DB} = locals.env;
  const queryView = url.searchParams.get('view');
  const view:VercelUsageView = queryView === 'breakdown' || queryView === 'group' ? queryView : 'services';
  const index = url.searchParams.get('page') ?? '';
  const page = /^[1-9]\d{0,5}$/.test(index) ? Number(index) : 1;
  const id = parseId(url.searchParams.get('batch'));
  const [history,batch] = await Promise.all([
    listVercelUsage(DB,parseId(url.searchParams.get('before'))),
    id ? loadVercelUsage(DB,id,view,page) : null
  ]);
  const canManage = locals.member?.role === 'owner' || locals.member?.role === 'admin';
  return {history,batch,canManage,limits};
};

export const actions:Actions = {
  preview:async ({locals,request,url,cookies}) => {
    if (!/^multipart\/form-data\s*;/i.test(request.headers.get('content-type') ?? '')) {
      return fail(415,{state:'badFile' as const});
    }
    let body:FormData;
    try {
      body = await readForm(request,locals.locale,limits.bytes+16*1024);
    } catch (cause) {
      if (isHttpError(cause,413)) return fail(413,{state:'limit' as const});
      if (isHttpError(cause,400)) return fail(400,{state:'badFile' as const});
      throw cause;
    }
    const [file,...extras] = body.getAll('source');
    if (!(file instanceof File) || extras.length || !file.size) return fail(400,{state:'badFile' as const});
    if (file.size > limits.bytes) return fail(413,{state:'limit' as const});
    let source:string;
    try {
      source = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await file.arrayBuffer());
    } catch {
      return fail(422,{state:'badFile' as const});
    }
    const result = await createVercelUsagePreview(locals.env.DB,locals.env.DATA_ENCRYPTION_KEY_V1,url.origin,
      cookies.get(sessionCookie),field(body,'scope') ?? '',source,new Date().toISOString());
    if (result.state === 'ready') return result;
    if (result.state === 'invalid') return fail(result.issue.code === 'limit' ? 413 : 422,result);
    if (result.state === 'scope') return fail(400,result);
    return fail(result.state === 'limit' ? 413 : 409,result);
  },
  confirm:async ({locals,request,url,cookies}) => {
    const body = await readForm(request,locals.locale,vercelPreviewFormLimit);
    const token = field(body,'preview');
    if (!token) return fail(400,{state:'badFile' as const});
    const result = await confirmVercelUsage(locals.env.DB,locals.env.DATA_ENCRYPTION_KEY_V1,url.origin,
      cookies.get(sessionCookie),token,new Date().toISOString());
    if (result.state === 'saved') redirect(303,batchUrl(result.id,url));
    return fail(409,result);
  },
  undo:async ({locals,request,url}) => {
    const body = await readForm(request,locals.locale);
    const id = parseId(field(body,'batchId'));
    if (!id) return fail(400,{state:'badFile' as const});
    if (!await undoVercelUsage(locals.env.DB,id,new Date().toISOString())) return fail(404,{state:'missing' as const});
    redirect(303,batchUrl(id,url));
  }
};
