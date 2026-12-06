import {error} from '@sveltejs/kit';
import {t} from '$lib/i18n';
import {loadAzureFocusCostUsageArchive} from '$lib/server/azure-focus-cost-usage-export';
import {readSelection} from '../query.server';
import type {RequestHandler} from './$types';

const errors = {
  selection: [400,'azureNativeExport.errorSelection'],
  scope: [422,'azureNativeExport.errorScope'],
  duplicate_month: [422,'azureNativeExport.errorDuplicateMonth'],
  columns: [422,'azureNativeExport.errorColumns'],
  value: [422,'azureNativeExport.errorValue'],
  unsafe_csv: [409,'azureNativeExport.errorUnsafeCsv'],
  limit: [413,'azureNativeExport.errorLimit'],
  unavailable: [409,'azureNativeExport.errorUnavailable'],
  archive: [409,'azureNativeExport.errorArchive']
} as const;

export const GET:RequestHandler = async ({locals,url}) => {
  const {anchor,selected} = readSelection(url.searchParams,locals.locale);
  const result = await loadAzureFocusCostUsageArchive(locals.env.DB,selected,anchor);
  if (result.state !== 'ready') {
    const [status,message] = errors[result.reason];
    error(status,t(locals.locale,message));
  }
  return new Response(result.csv,{headers:{
    'content-type':'text/csv; charset=utf-8',
    'content-disposition':'attachment; filename="finopsdeck-azure-focus-1.0r2-cost-and-usage.csv"',
    'cache-control':'private, no-store',
    'x-content-type-options':'nosniff'
  }});
};
