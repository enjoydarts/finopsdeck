import { fail } from '@sveltejs/kit';
import { compareUploadedOciReports, ociCostReportUploadLimits } from '$lib/server/oci-cost-report-upload';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = () => ({limits:ociCostReportUploadLimits});

export const actions: Actions = {
  compare: async ({ request }) => {
    const result = await compareUploadedOciReports(request,new Date().toISOString());
    if (result.state === 'ready') return {report:result};
    return fail(result.state === 'limit' ? 413 : 422,{failure:result});
  }
};
