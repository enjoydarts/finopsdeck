import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { t } from '$lib/i18n';
import { awsCostExplorerUsageForecastScope, readAwsCostExplorerUsageForecast } from '$lib/server/aws-cost-explorer-usage-forecast';
import { hasWorkspacePermission } from '$lib/server/workspace-permissions';

export const GET: RequestHandler = async ({locals,url}) => {
  if (!hasWorkspacePermission(locals.member?.role,'admin')) {
    return json({error:{code:'forbidden',message:t(locals.locale,'error.forbidden')}},{status:403});
  }
  const query = url.searchParams;
  const input = awsCostExplorerUsageForecastScope.safeParse(Object.fromEntries(query));
  if (!input.success || query.size !== 1) {
    return json({error:{code:'invalid_input',message:t(locals.locale,'error.invalidForm')}},{status:400});
  }
  const now = new Date();
  return json({data:await readAwsCostExplorerUsageForecast(locals.env.DB,input.data,now),meta:{asOf:now.toISOString()}});
};
