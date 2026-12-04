import { z } from 'zod';
import type { PageServerLoad } from './$types';
import { providerConnections } from '$lib/server/data';
import { loadOpenAICostAnomalies, openAICostAnomalyDate } from '$lib/server/openai-cost-anomalies';

export const load: PageServerLoad = async ({ locals, url }) => {
  const now = new Date();
  const choices = (await providerConnections(locals.env.DB,'openai')).map(({id,label})=>({id,label}));
  const selected = url.searchParams.getAll('connectionId');
  const requested = z.uuid().safeParse(selected[0]);
  const connectionId = selected.length===0 ? (choices.length===1 ? choices[0]!.id : undefined) :
    selected.length===1 && requested.success ? choices.find(({id})=>id===requested.data.toLowerCase())?.id : undefined;
  const dates = url.searchParams.getAll('date');
  const date = dates.length<=1 ? openAICostAnomalyDate(dates[0],now) : null;
  const latestDate = openAICostAnomalyDate(undefined,now)!;
  const report = connectionId && date
    ? await loadOpenAICostAnomalies(locals.env.DB,now,{connectionId,date}) : null;
  return {choices,connectionId,date,latestDate,report};
};
