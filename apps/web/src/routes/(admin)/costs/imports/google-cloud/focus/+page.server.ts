import {gcpFocusArchive} from '$lib/server/gcp-billing-imports';
import {gcpBillingPage} from '$lib/server/gcp-billing-page';
import {loadGcpFocusMonthComparison} from '$lib/server/gcp-focus-month-comparison';
import type {PageServerLoad} from './$types';

const page = gcpBillingPage('focus',gcpFocusArchive);
export const load = (async ({locals,url}) => {
  const loaded = await page.load({locals,url});
  const batch = loaded.batch?.batch;
  const comparisonOpen = batch?.active === true && url.searchParams.get('compare') === '1';
  const monthComparison = comparisonOpen ? await loadGcpFocusMonthComparison(locals.env.DB,batch.id) : null;
  return {...loaded,comparisonOpen,monthComparison};
}) satisfies PageServerLoad;
export const actions: typeof page.actions = {
  preview:page.actions.preview,confirm:page.actions.confirm,undo:page.actions.undo
};
