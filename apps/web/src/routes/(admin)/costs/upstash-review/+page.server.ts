import type { PageServerLoad } from './$types';
import { providerConnections } from '$lib/server/data';
import { loadUpstashIdleReview } from '$lib/server/upstash-idle-review';

export const load: PageServerLoad = async ({ locals,url }) => {
  const requests = url.searchParams.getAll('connectionId');
  const choices = (await providerConnections(locals.env.DB,'upstash')).filter(row=>row.status!=='paused')
    .map(({id,label})=>({id,label}));
  const selected = requests.length===1 ? choices.find(row=>row.id===requests[0]) :
    requests.length===0 && choices.length===1 ? choices[0] : undefined;
  return {choices,selected:selected?.id ?? '',invalidSelection:requests.length>0 && !selected,
    report:selected ? await loadUpstashIdleReview(locals.env.DB,selected.id) : null};
};
