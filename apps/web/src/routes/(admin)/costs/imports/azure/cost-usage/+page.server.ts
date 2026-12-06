import {listAzureFocusCostUsageCandidates} from '$lib/server/azure-focus-cost-usage-export';
import {azureFocusCostUsageExportLimits} from '$lib/server/azure-focus-format';
import {readSelection} from './query.server';
import type {PageServerLoad} from './$types';

export const load:PageServerLoad = async ({locals,url}) => {
  const {anchor,before,selected} = readSelection(url.searchParams,locals.locale,true);
  const page = await listAzureFocusCostUsageCandidates(locals.env.DB,{anchor,before,selected});
  return {
    ...page,
    before:before ?? null,
    maxBatches:azureFocusCostUsageExportLimits.archives,
    unavailable:Boolean(anchor && !page.anchor) || page.selectedCandidates.length !== selected.length
  };
};
