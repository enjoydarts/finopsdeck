import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { t } from '$lib/i18n';
import { awsCostExplorerUsageScope, readAwsCostExplorerUsage } from '$lib/server/aws-cost-explorer-usage-review';
import { hasWorkspacePermission } from '$lib/server/workspace-permissions';

export const GET: RequestHandler = async ({locals,url}) => {
  if (!hasWorkspacePermission(locals.member?.role,'admin')) {
    return json({error:{code:'forbidden',message:t(locals.locale,'error.forbidden')}},{status:403});
  }
  const query = url.searchParams;
  const input = awsCostExplorerUsageScope.safeParse(Object.fromEntries(query));
  if (!input.success || query.size !== (input.data.date === undefined ? 1 : 2)) {
    return json({error:{code:'invalid_input',message:t(locals.locale,'error.invalidForm')}},{status:400});
  }
  const asOf = new Date().toISOString();
  return json({data:await readAwsCostExplorerUsage(locals.env.DB,input.data),meta:{asOf}});
};
