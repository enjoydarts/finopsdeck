import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { t } from '$lib/i18n';
import { openRouterUnitCostScope, readOpenRouterUnitCostReport } from '$lib/server/openrouter-unit-costs';

export const GET: RequestHandler = async ({locals,url}) => {
  const invalid = () => json({
    error:{code:'invalid_input',message:t(locals.locale,'error.invalidForm')}
  },{status:400});
  const query = url.searchParams;
  if (query.size !== 3) return invalid();
  const input = openRouterUnitCostScope.safeParse(Object.fromEntries(query));
  if (!input.success) return invalid();
  const now = new Date();
  const data = await readOpenRouterUnitCostReport(locals.env.DB,input.data,now);
  return data ? json({data,meta:{asOf:now.toISOString()}}) : invalid();
};
