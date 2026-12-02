import { error, fail } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { readForm } from '$lib/server/forms';
import {
  openAiCostBreakdownMaxDays, openAiCostBreakdownRange, openAiCostConnection, runOpenAiCostReport
} from '$lib/server/openai-costs';
import type { Actions, PageServerLoad } from './$types';

const dayMilliseconds = 86_400_000;
const invalidRange = 'invalidRange';

function field(form: FormData, name: string) {
  const [value, ...extras] = form.getAll(name);
  return typeof value === 'string' && !extras.length ? value : null;
}

export const load: PageServerLoad = async ({ locals, params }) => {
  const saved = await openAiCostConnection(locals.env.DB,params.id);
  if (!saved) error(404,t(locals.locale,'error.connectionNotFound'));
  const now = Date.now();
  const day = (before: number) => new Date(now - before * dayMilliseconds).toISOString().slice(0,10);
  return {...saved,defaults:{from:day(7),to:day(1)},maxDays:openAiCostBreakdownMaxDays};
};

export const actions: Actions = {
  read: async ({ locals, params, request }) => {
    const form = await readForm(request,locals.locale,1024);
    const now = new Date();
    const range = openAiCostBreakdownRange(field(form,'from'),field(form,'to'),now);
    const grouping = field(form,'grouping');
    if (!range || (grouping !== 'project_id' && grouping !== 'line_item')) {
      return fail(400,{error:invalidRange});
    }
    const input = {...range,grouping};
    const result = await runOpenAiCostReport(locals.env,params.id,range,grouping,{now,signal:request.signal});
    if ('error' in result) return fail(result.status,{input,error:result.error,retryAt:result.retryAt});
    return {input,report:result.report};
  }
};
