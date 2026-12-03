import {error} from '@sveltejs/kit';
import {t} from '$lib/i18n';
import {focusInvoiceExportErrors,focusInvoiceExportErrorStatus,loadFocusInvoiceExport} from '$lib/server/focus-invoice-export';
import type {RequestHandler} from './$types';

export const GET:RequestHandler = async ({locals,url}) => {
  const result = await loadFocusInvoiceExport(locals.env.DB,url.searchParams.getAll('batch'));
  if (result.state !== 'ready') error(focusInvoiceExportErrorStatus(result.state),t(locals.locale,focusInvoiceExportErrors[result.state]));
  return new Response(result.csv,{headers:{
    'content-type':'text/csv; charset=utf-8',
    'content-disposition':'attachment; filename="finopsdeck-focus-1.4-invoice-detail.csv"',
    'cache-control':'private, no-store'
  }});
};
