import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { t } from '$lib/i18n';
import { neonComputeQuoteScope } from '$lib/server/neon-compute-estimate';
import { loadNeonTransferForecast } from '$lib/server/neon-transfer-forecast';

export const GET: RequestHandler = async ({locals,url}) => {
  const query = url.searchParams;
  const input = neonComputeQuoteScope.safeParse(Object.fromEntries(query));
  if (query.size !== 1 || !input.success) {
    return json({error:{code:'invalid_input',message:t(locals.locale,'error.invalidForm')}},{status:400});
  }
  const now = new Date();
  const data = await loadNeonTransferForecast(locals.env.DB,input.data.connectionId.toLowerCase(),now);
  return json({data,meta:{asOf:now.toISOString()}});
};
