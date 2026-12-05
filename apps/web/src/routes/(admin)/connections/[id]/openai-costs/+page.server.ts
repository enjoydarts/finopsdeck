import { error, fail } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { readForm } from '$lib/server/forms';
import {
  isOpenAiCostGrouping, openAiCostBreakdownMaxDays, openAiCostBreakdownRange, openAiCostConnection, runOpenAiCostReport
} from '$lib/server/openai-costs';
import { listOpenAiCostArchives, readOpenAiCostArchive } from '$lib/server/openai-cost-archive';
import { compareOpenAiGroupedCosts } from '$lib/server/openai-grouped-cost-comparison';
import type { Actions, PageServerLoad } from './$types';

const dayMilliseconds = 86_400_000;
const invalidRange = 'invalidRange';
const archiveIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function duration(value: string | null) {
  return value === '1' ? 1 : value === '7' ? 7 : value === '14' ? 14 : null;
}

function field(form: FormData, name: string) {
  const [value, ...extras] = form.getAll(name);
  return typeof value === 'string' && !extras.length ? value : null;
}

export const load: PageServerLoad = async ({ locals, params, url }) => {
  const {DB} = locals.env;
  const saved = await openAiCostConnection(DB,params.id);
  if (!saved) error(404,t(locals.locale,'error.connectionNotFound'));
  const [archiveId,...extraArchives] = url.searchParams.getAll('archive');
  const [selectedDays,...extraDays] = url.searchParams.getAll('comparisonDays');
  const comparisonDays = duration(selectedDays ?? '1');
  if (archiveId !== undefined && (extraArchives.length || !archiveIdPattern.test(archiveId))) {
    error(404,t(locals.locale,'error.notFoundDescription'));
  }
  if (archiveId !== undefined && (comparisonDays === null || extraDays.length)) {
    error(400,t(locals.locale,'error.invalidForm'));
  }
  const [archives,selected] = await Promise.all([
    listOpenAiCostArchives(DB,params.id).catch(()=>{
      console.warn('OpenAI cost archive list unavailable');
      return null;
    }),
    archiveId === undefined ? null : readOpenAiCostArchive(DB,params.id,archiveId).catch(()=>{
      error(503,t(locals.locale,'common.unavailable'));
    })
  ]);
  if (archiveId !== undefined && selected === null) error(404,t(locals.locale,'error.notFoundDescription'));
  const archive = selected && comparisonDays !== null
    ? {...selected,comparisonDays,comparison:compareOpenAiGroupedCosts(selected.report,comparisonDays)} : null;
  const now = Date.now();
  const day = (before: number) => new Date(now - before * dayMilliseconds).toISOString().slice(0,10);
  return {...saved,defaults:{from:day(7),to:day(1)},maxDays:openAiCostBreakdownMaxDays,
    archives:archives ?? [],archiveListUnavailable:archives === null,archive};
};

export const actions: Actions = {
  read: async ({ locals, params, request }) => {
    const form = await readForm(request,locals.locale,1024);
    const now = new Date();
    const range = openAiCostBreakdownRange(field(form,'from'),field(form,'to'),now);
    const grouping = field(form,'grouping');
    const comparisonDays = duration(form.has('comparisonDays') ? field(form,'comparisonDays') : '1');
    const saveArchive = form.has('saveArchive');
    const validGrouping = isOpenAiCostGrouping(grouping);
    if (!range || !validGrouping || comparisonDays === null || (saveArchive && field(form,'saveArchive') !== 'yes')) {
      return fail(400,{error:invalidRange,input:{...range,
        grouping:validGrouping ? grouping : undefined,comparisonDays:comparisonDays ?? undefined}});
    }
    const input = {...range,grouping,comparisonDays};
    const result = await runOpenAiCostReport(locals.env,params.id,range,grouping,{
      now,signal:request.signal,saveArchive
    });
    if ('error' in result) return fail(result.status,{input,error:result.error,retryAt:result.retryAt});
    return {input,report:result.report,comparison:compareOpenAiGroupedCosts(result.report,comparisonDays),
      savedReconciliation:result.savedReconciliation,...(result.archiveState ? {archiveState:result.archiveState} : {})};
  }
};
