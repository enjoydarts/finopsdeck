import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { t } from '$lib/i18n';
import { loadNeonComputeCycle } from '$lib/server/neon-compute-cycle';
import { neonComputeQuoteScope } from '$lib/server/neon-compute-estimate';

export const GET: RequestHandler = async ({locals,url}) => {
  const query = url.searchParams;
  const input = neonComputeQuoteScope.safeParse(Object.fromEntries(query));
  if (query.size !== 1 || !input.success) {
    return json({error:{code:'invalid_input',message:t(locals.locale,'error.invalidForm')}},{status:400});
  }
  const now = new Date();
  const {forecast,backtest} = await loadNeonComputeCycle(locals.env.DB,input.data.connectionId.toLowerCase(),now);
  return json({data:{forecast,backtest},meta:{asOf:now.toISOString()}});
};
