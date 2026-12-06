import { error, fail, redirect } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { sessionCookie } from '$lib/server/auth';
import { readForm } from '$lib/server/forms';
import { confirmAwsCostExplorer, loadAwsCostExplorer, prepareAwsCostExplorer } from '$lib/server/aws-cost-explorer';
import { compareAwsCostExplorerReport } from '$lib/server/aws-cost-explorer-comparison';
import { reviewSavedAwsCostExplorerUsage } from '$lib/server/aws-cost-explorer-usage-review';
import { awsCostExplorerDay } from '../../../../../../../../packages/plugin-sdk/src/aws-cost-explorer.ts';
import { costChangePeriods } from '../../../../../../../../packages/pricing/src/cost-changes.ts';
import { subtractDecimal } from '../../../../../../../../packages/pricing/src/decimal.ts';
import {
  awsCostExplorerCostPerRequestUsd, awsCostExplorerInput, awsCostExplorerMaxCostUsd, awsCostExplorerMaxDays, awsCostExplorerMaxRequests
} from '../../../../../../../../packages/providers/aws/cost-explorer.ts';
import type { Actions, PageServerLoad } from './$types';

const dayMilliseconds = 86_400_000;
const servicePreviewLimit = 12;
const invalidInput = 'invalidInput';
const confirmationRequired = 'confirmationRequired';

function field(form: FormData, name: string) {
  const [value,...extras] = form.getAll(name);
  return typeof value === 'string' && extras.length === 0 ? value : null;
}

function selectedComparison(url: URL) {
  const value = url.searchParams.get('comparison');
  return costChangePeriods.find(period => period === value);
}

function selectedAnomalyDate(url: URL) {
  const [value,...extras] = url.searchParams.getAll('anomalyDate');
  return extras.length === 0 && awsCostExplorerDay(value) ? value : undefined;
}

function comparisonPreview(comparison: ReturnType<typeof compareAwsCostExplorerReport>) {
  if (!comparison) return null;
  return {
    ...comparison,
    comparisons: comparison.comparisons.map(({ currency, current, previous, delta, services }) => {
      const items = services.items.toSorted((a, b) => {
        const difference = subtractDecimal(b.delta.replace(/^-/, ''), a.delta.replace(/^-/, ''));
        return difference === '0' ? 0 : difference.startsWith('-') ? -1 : 1;
      }).slice(0, servicePreviewLimit);
      const otherCount = services.items.length - items.length;
      const remaining = (field: 'current' | 'previous' | 'delta', total: string) =>
        items.reduce((amount, item) => subtractDecimal(amount, item[field]), total);
      const other = otherCount ? {
        count: otherCount,
        current: remaining('current', current),
        previous: remaining('previous', previous),
        delta: remaining('delta', delta)
      } : null;
      return { currency, current, previous, delta, items, other };
    })
  };
}

export const load: PageServerLoad = async ({locals,params,url}) => {
  const saved = await loadAwsCostExplorer(locals.env.DB,params.id);
  if (!saved) error(404,t(locals.locale,'error.connectionNotFound'));
  const now = Date.now();
  const day = (offset:number) => new Date(now - offset * dayMilliseconds).toISOString().slice(0,10);
  const comparisonSelection = selectedComparison(url);
  const comparison = saved.report ? comparisonPreview(compareAwsCostExplorerReport(saved.report, comparisonSelection ?? 'day')) : null;
  const requested = selectedAnomalyDate(url);
  const anomalyDate = requested && saved.report?.grouping === 'usage-service' &&
    requested >= saved.report.from && requested <= saved.report.to ? requested : null;
  const anomaly = await reviewSavedAwsCostExplorerUsage(locals.env.DB,saved,anomalyDate ?? undefined);
  return {...saved,comparisonSelection,comparison,anomalyDate,anomaly,
    defaults:{from:day(7),to:day(1),grouping:'total' as const},maxDays:awsCostExplorerMaxDays,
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
    const selection = selectedComparison(url);
    const date = selectedAnomalyDate(url);
    const query = new URLSearchParams();
    if (selection) query.set('comparison',selection);
    if (date) query.set('anomalyDate',date);
    redirect(303, query.size ? url.pathname + '?' + query : url.pathname);
  }
};
