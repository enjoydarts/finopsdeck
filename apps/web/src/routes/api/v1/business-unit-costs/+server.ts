import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { t } from '$lib/i18n';
import { businessUnitCountScope, loadBusinessUnitCost } from '$lib/server/business-unit-costs';

export const GET: RequestHandler = async ({locals,url})=>{
  const query=url.searchParams;
  const selected=businessUnitCountScope.safeParse(Object.fromEntries(query));
  if (query.size!==1 || !selected.success) return json({
    error:{code:'invalid_input',message:t(locals.locale,'error.invalidForm')}
  },{status:400});
  const now=new Date();
  const data=await loadBusinessUnitCost(locals.env.DB,selected.data.countId,now);
  return data ? json({data,meta:{asOf:now.toISOString()}}) : json({
    error:{code:'not_found',message:t(locals.locale,'businessCost.noRecord')}
  },{status:404});
};
