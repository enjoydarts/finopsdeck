import {confirmGcpBillingImport,createGcpBillingPreview,listGcpBillingImports,loadGcpBillingImport,
  undoGcpBillingImport} from '$lib/server/gcp-billing-imports';
import {loadGcpBillingMonthComparison} from '$lib/server/gcp-billing-month-comparison';
import {gcpBillingPage} from '$lib/server/gcp-billing-page';
import type {PageServerLoad} from './$types';

const page = gcpBillingPage('standard',{
  list:listGcpBillingImports,load:loadGcpBillingImport,preview:createGcpBillingPreview,
  confirm:confirmGcpBillingImport,undo:undoGcpBillingImport
});
export const load = (async ({locals,url}) => {
  const loaded = await page.load({locals,url});
  const batch = loaded.batch?.batch;
  const comparisonOpen = batch?.active === true && url.searchParams.get('compare') === '1';
  const drivers = url.searchParams.getAll('drivers');
  const driversOpen = comparisonOpen && url.searchParams.getAll('compare').length === 1 &&
    drivers.length === 1 && drivers[0] === '1';
  const monthComparison = comparisonOpen
    ? await loadGcpBillingMonthComparison(locals.env.DB,batch.id,{drivers:driversOpen})
    : null;
  return {...loaded,comparisonOpen,driversOpen,monthComparison};
}) satisfies PageServerLoad;
export const actions: typeof page.actions = {
  preview:page.actions.preview,confirm:page.actions.confirm,undo:page.actions.undo
};
