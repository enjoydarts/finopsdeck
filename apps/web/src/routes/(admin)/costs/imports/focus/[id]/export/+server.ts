import {error} from '@sveltejs/kit';
import {z} from 'zod';
import {t} from '$lib/i18n';
import {loadFocusInvoiceSource} from '$lib/server/focus-invoice-imports';
import type {RequestHandler} from './$types';

export const GET:RequestHandler = async ({params,locals,url}) => {
  const [format,...extras] = url.searchParams.getAll('format');
  if (extras.length || (format !== 'source' && format !== 'csv')) error(400,t(locals.locale,'error.invalidForm'));
  const id = z.uuid().safeParse(params.id);
  if (!id.success) error(404,t(locals.locale,'error.notFound'));
  const source = await loadFocusInvoiceSource(locals.env.DB,id.data.toLowerCase());
  if (!source) error(404,t(locals.locale,'error.notFound'));
  const csv = format === 'csv';
  if (csv && !source.csvSafe) error(409,t(locals.locale,'focusInvoice.unsafeCsv'));
  return new Response(source.source,{headers:{
    'content-type':csv ? 'text/csv; charset=utf-8' : 'application/octet-stream',
    'content-disposition':`attachment; filename="finopsdeck-focus-1.4-invoice-detail-${id.data}.${csv ? 'csv' : 'txt'}"`,
    'cache-control':'private, no-store'
  }});
};
