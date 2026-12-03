import {error} from '@sveltejs/kit';
import {z} from 'zod';
import {t} from '$lib/i18n';
import {isAwsFocusPartName} from '$lib/server/aws-focus-format';
import {loadAwsFocusSource} from '$lib/server/aws-focus-imports';
import {decodeAwsFocusGzipBytes,isAwsFocusGzipFilenameSafe,readAwsFocusGzip} from '$lib/server/aws-focus-upload';
import type {RequestHandler} from './$types';

export const GET:RequestHandler = async ({params,locals,url}) => {
  const [part,...extraParts] = url.searchParams.getAll('part');
  const [format,...extraFormats] = url.searchParams.getAll('format');
  if (extraParts.length || extraFormats.length || (part !== undefined && !isAwsFocusPartName(part)) ||
    (format !== undefined && (format !== 'text' || part === undefined))) {
    error(400,t(locals.locale,'error.invalidForm'));
  }
  const id = z.uuid().safeParse(params.id);
  if (!id.success) error(404,t(locals.locale,'error.notFound'));
  const source = await loadAwsFocusSource(locals.env.DB,id.data.toLowerCase(),part);
  if (!source) error(404,t(locals.locale,'error.notFound'));
  const headers = new Headers({'cache-control':'private, no-store','x-content-type-options':'nosniff'});
  if (part === undefined) {
    headers.set('content-type','application/json; charset=utf-8');
    headers.set('content-disposition','attachment; filename="manifest.json"');
    return new Response(source.source,{headers});
  }
  if (format === 'text') {
    const result = await readAwsFocusGzip(source.source);
    if (result.state !== 'ready') error(500,t(locals.locale,'error.internalError'));
    headers.set('content-type','text/plain; charset=utf-8');
    headers.set('content-disposition',`attachment; filename="${part.slice(0,-3)}.txt"`);
    return new Response(result.csv,{headers});
  }
  if (!source.csvSafe) error(409,t(locals.locale,'awsFocus.unsafeCsv'));
  const result = decodeAwsFocusGzipBytes(source.source);
  if (result.state !== 'ready') error(500,t(locals.locale,'error.internalError'));
  if (!isAwsFocusGzipFilenameSafe(result.gzip,part)) error(409,t(locals.locale,'awsFocus.unsafeCsv'));
  headers.set('content-type','application/gzip');
  headers.set('content-disposition',`attachment; filename="${part}"`);
  return new Response(result.gzip,{headers});
};
