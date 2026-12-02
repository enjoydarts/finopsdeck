import {error} from '@sveltejs/kit';
import {z} from 'zod';
import {t} from '$lib/i18n';
import {isAzureFocusPartName} from '$lib/server/azure-focus-format';
import {loadAzureFocusSource} from '$lib/server/azure-focus-imports';
import type {RequestHandler} from './$types';

export const GET:RequestHandler = async ({params,locals,url}) => {
  const [part,...extraParts] = url.searchParams.getAll('part');
  const [format,...extraFormats] = url.searchParams.getAll('format');
  if (extraParts.length || extraFormats.length || (part !== undefined && !isAzureFocusPartName(part)) ||
    (format !== undefined && (format !== 'text' || part === undefined))) {
    error(400,t(locals.locale,'error.invalidForm'));
  }
  const id = z.uuid().safeParse(params.id);
  if (!id.success) error(404,t(locals.locale,'error.notFound'));
  const source = await loadAzureFocusSource(locals.env.DB,id.data.toLowerCase(),part);
  if (!source) error(404,t(locals.locale,'error.notFound'));
  const csv = part !== undefined && format !== 'text';
  if (csv && !source.csvSafe) error(409,t(locals.locale,'azureFocus.unsafeCsv'));
  const name = part === undefined ? 'manifest.json' : csv ? part : part + '.txt';
  return new Response(source.source,{headers:{
    'content-type':part === undefined ? 'application/json; charset=utf-8' : csv ? 'text/csv; charset=utf-8' : 'text/plain; charset=utf-8',
    // The importer validates and archives only ASCII CSV basenames. Source lookup verifies membership before use.
    'content-disposition':`attachment; filename="${name}"`,
    'cache-control':'private, no-store',
    'x-content-type-options':'nosniff'
  }});
};
