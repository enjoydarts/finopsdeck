import { error, fail, redirect } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { sessionCookie } from '$lib/server/auth';
import { readForm } from '$lib/server/forms';
import { confirmAwsCostExplorer, loadAwsCostExplorer, prepareAwsCostExplorer } from '$lib/server/aws-cost-explorer';
import {
  awsCostExplorerCostPerRequestUsd, awsCostExplorerInput, awsCostExplorerMaxCostUsd, awsCostExplorerMaxDays, awsCostExplorerMaxRequests
} from '../../../../../../../../packages/providers/aws/cost-explorer.ts';
import type { Actions, PageServerLoad } from './$types';

const dayMilliseconds = 86_400_000;
const invalidInput = 'invalidInput';
const confirmationRequired = 'confirmationRequired';

function field(form: FormData, name: string) {
  const [value,...extras] = form.getAll(name);
  return typeof value === 'string' && extras.length === 0 ? value : null;
}

export const load: PageServerLoad = async ({locals,params}) => {
  const saved = await loadAwsCostExplorer(locals.env.DB,params.id);
  if (!saved) error(404,t(locals.locale,'error.connectionNotFound'));
  const now = Date.now();
  const day = (offset:number) => new Date(now - offset * dayMilliseconds).toISOString().slice(0,10);
  return {...saved,defaults:{from:day(7),to:day(1),grouping:'total' as const},maxDays:awsCostExplorerMaxDays,
    maxRequests:awsCostExplorerMaxRequests,costPerRequestUsd:awsCostExplorerCostPerRequestUsd,maxCostUsd:awsCostExplorerMaxCostUsd};
};

export const actions: Actions = {
  prepare: async ({locals,params,request,cookies}) => {
    const form = await readForm(request,locals.locale,1024);
    const now = new Date();
    let input;
    try {
      input = awsCostExplorerInput(field(form,'from'),field(form,'to'),field(form,'grouping'),now);
    } catch {
      return fail(400,{error:invalidInput});
    }
    const result = await prepareAwsCostExplorer(locals.env.DB,params.id,cookies.get(sessionCookie) ?? '',input,now);
    if ('quote' in result) return {input,quote:result.quote};
    return fail(result.status,{input,error:result.error,retryAt:result.retryAt});
  },
  confirm: async ({locals,params,request,cookies,url}) => {
    const form = await readForm(request,locals.locale,1024);
    if (field(form,'acceptCharge') !== 'yes') return fail(400,{error:confirmationRequired});
    const result = await confirmAwsCostExplorer(locals.env,params.id,cookies.get(sessionCookie) ?? '',field(form,'quoteId') ?? '',
      {now:new Date(),signal:request.signal});
    if ('error' in result) return fail(result.status,{error:result.error,retryAt:result.retryAt});
    redirect(303,url.pathname);
  }
};
