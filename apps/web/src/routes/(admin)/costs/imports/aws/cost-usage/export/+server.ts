import {error} from '@sveltejs/kit';
import {t} from '$lib/i18n';
import {awsCostUsageExportErrors,awsCostUsageExportErrorStatus,loadAwsFocusCostUsageArchive} from '$lib/server/aws-focus-cost-usage-export';
import type {RequestHandler} from './$types';

export const GET:RequestHandler = async ({locals,url}) => {
  const result = await loadAwsFocusCostUsageArchive(locals.env.DB,url.searchParams.getAll('batch'));
  if (result.state !== 'ready') error(awsCostUsageExportErrorStatus(result.reason),t(locals.locale,awsCostUsageExportErrors[result.reason]));
  return new Response(result.csv,{headers:{
    'content-type':'text/csv; charset=utf-8',
    'content-disposition':'attachment; filename="finopsdeck-aws-focus-1.2-cost-and-usage.csv"',
    'cache-control':'private, no-store',
    'x-content-type-options':'nosniff'
  }});
};
