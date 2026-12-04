import {fail,isHttpError,redirect} from '@sveltejs/kit';
import {z} from 'zod';
import {awsFocusLimits as limits} from '$lib/server/aws-focus-format';
import {
  awsFocusPreviewFormLimit,confirmAwsFocusImport,createAwsFocusPreview,listAwsFocusImports,
  loadAwsFocusImport,undoAwsFocusImport
} from '$lib/server/aws-focus-imports';
import {awsFocusArchiveUpload,type AwsFocusUpload} from '$lib/server/aws-focus-upload';
import {awsFocusS3Budget,confirmAwsFocusS3Read,listAwsFocusS3Connections,prepareAwsFocusS3Read} from '$lib/server/aws-focus-s3';
import {sessionCookie} from '$lib/server/auth';
import {readForm} from '$lib/server/forms';
import type {Actions,PageServerLoad} from './$types';

const invalidS3 = 'invalid';
const unavailableQuote = 'quoteUnavailable';

function parseId(value:unknown) {
  const result = z.uuid().safeParse(value);
  return result.success ? result.data.toLowerCase() : undefined;
}

function batchUrl(id:string,url:URL) {
  const query = new URLSearchParams({batch:id});
  const before = parseId(url.searchParams.get('before'));
  if (before) query.set('before',before);
  return '/costs/imports/aws?' + query + '#aws-focus-batch';
}

function field(body:FormData,name:string) {
  const [value,...extras] = body.getAll(name);
  return typeof value === 'string' && !extras.length ? value : null;
}

function previewResponse(result:Awaited<ReturnType<typeof createAwsFocusPreview>>) {
  if (result.state === 'ready') return result;
  if (result.state === 'invalid') return fail(result.issues.some(issue => issue.code === 'limit') ? 413 : 422,result);
  if (result.state === 'limit') return fail(413,result);
  return fail(result.state === 'badFile' ? 422 : 409,result);
}

export const load:PageServerLoad = async ({locals,url}) => {
  const {DB} = locals.env;
  const id = parseId(url.searchParams.get('batch'));
  const requested = url.searchParams.get('page') ?? '';
  const page = /^[1-9]\d{0,5}$/.test(requested) ? Number(requested) : 1;
  const canReadS3 = locals.member?.role === 'owner' || locals.member?.role === 'admin';
  const [history,batch,s3Connections] = await Promise.all([
    listAwsFocusImports(DB,parseId(url.searchParams.get('before'))),id ? loadAwsFocusImport(DB,id,page) : null,
    canReadS3 ? listAwsFocusS3Connections(DB) : []
  ]);
  return {limits,history,batch,canReadS3,s3Connections,s3Budget:awsFocusS3Budget};
};

export const actions:Actions = {
  quoteS3:async ({locals,request,cookies,url}) => {
    const body = await readForm(request,locals.locale,4096);
    const id = parseId(field(body,'connection'));
    if (!id) return fail(400,{state:'s3Error',error:invalidS3} as const);
    const result = await prepareAwsFocusS3Read(locals.env,cookies.get(sessionCookie),url.origin,id,
      field(body,'manifestUri'),field(body,'owner'),new Date());
    return result.state === 's3Quote' ? result : fail(result.status,result);
  },
  readS3:async ({locals,request,cookies,url}) => {
    const body = await readForm(request,locals.locale,1024);
    if (field(body,'acceptCharge') !== 'yes') return fail(400,{state:'s3Error',error:unavailableQuote} as const);
    const result = await confirmAwsFocusS3Read(locals.env,cookies.get(sessionCookie),url.origin,field(body,'quote'),
      {signal:request.signal});
    return result.state === 's3Error' ? fail(result.status,result) : previewResponse(result);
  },
  preview:async ({locals,request,url}) => {
    if (!/^multipart\/form-data\s*;/i.test(request.headers.get('content-type') ?? '')) {
      return fail(415,{state:'badFile' as const});
    }
    let body:FormData;
    try {
      body = await readForm(request,locals.locale,limits.manifestBytes + limits.compressedBytes + 32 * 1024);
    } catch (cause) {
      if (isHttpError(cause,413)) return fail(413,{state:'limit' as const});
      if (isHttpError(cause,400)) return fail(400,{state:'badFile' as const});
      throw cause;
    }
    const [manifest,...extraManifests] = body.getAll('manifest');
    const [complete,...extraDeclarations] = body.getAll('complete');
    const files = body.getAll('files');
    if (!(manifest instanceof File) || !manifest.size || extraManifests.length || complete !== 'yes' || extraDeclarations.length ||
      !files.length || !files.every((file):file is File => file instanceof File && Boolean(file.size))) {
      return fail(400,{state:'badFile' as const});
    }
    if (files.length > limits.parts || manifest.size > limits.manifestBytes ||
      files.reduce((sum,file) => sum + file.size,0) > limits.compressedBytes) return fail(413,{state:'limit' as const});
    let source:AwsFocusUpload;
    try {
      source = await awsFocusArchiveUpload(manifest,files);
    } catch {
      return fail(422,{state:'badFile' as const});
    }
    const result = await createAwsFocusPreview(locals.env.DB,locals.env.DATA_ENCRYPTION_KEY_V1,url.origin,source,new Date().toISOString());
    return previewResponse(result);
  },
  confirm:async ({locals,request,url}) => {
    const body = await readForm(request,locals.locale,awsFocusPreviewFormLimit);
    const [token,...extras] = body.getAll('preview');
    if (typeof token !== 'string' || extras.length) return fail(400,{state:'badFile' as const});
    const result = await confirmAwsFocusImport(locals.env.DB,locals.env.DATA_ENCRYPTION_KEY_V1,url.origin,token,new Date().toISOString());
    if (result.state === 'saved') redirect(303,batchUrl(result.id,url));
    return fail(409,result);
  },
  undo:async ({locals,request,url}) => {
    const body = await readForm(request,locals.locale);
    const [value,...extras] = body.getAll('batchId');
    const id = parseId(value);
    if (!id || extras.length) return fail(400,{state:'badFile' as const});
    if (!await undoAwsFocusImport(locals.env.DB,id,new Date().toISOString())) return fail(404,{state:'missing' as const});
    redirect(303,batchUrl(id,url));
  }
};
