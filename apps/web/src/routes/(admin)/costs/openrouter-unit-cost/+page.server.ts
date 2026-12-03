import type { PageServerLoad } from './$types';
import { providerConnections } from '$lib/server/data';
import { loadOpenRouterUnitCosts, openRouterUnitCostDates } from '$lib/server/openrouter-unit-costs';

export const load: PageServerLoad = async ({ locals,url }) => {
  const now = new Date();
  const yesterday = new Date(now.getTime()-86_400_000).toISOString().slice(0,10);
  const from = url.searchParams.get('from') ?? yesterday;
  const to = url.searchParams.get('to') ?? yesterday;
  const requested = url.searchParams.getAll('connectionId');
  const choices = (await providerConnections(locals.env.DB,'openrouter')).map(({id,label})=>({id,label}));
  const selected = requested.length === 1 ? choices.find(choice=>choice.id === requested[0]) :
    requested.length === 0 && choices.length === 1 ? choices[0] : undefined;
  const invalidConnection = requested.length > 0 && !selected;
  const invalidDates = !openRouterUnitCostDates(from,to,now);
  const report = selected && !invalidDates
    ? await loadOpenRouterUnitCosts(locals.env.DB,{connectionId:selected.id,from,to,now}) : null;
  return {choices,selected:selected?.id ?? '',from,to,yesterday,invalidConnection,invalidDates,report};
};
