import type { PageServerLoad } from './$types';
import { dashboard } from '$lib/server/data';
import { addDisplayConversions } from '$lib/server/fx';

export const load: PageServerLoad = async ({ locals }) => {
  const data = await dashboard(locals.env.DB);
  return { ...data, metrics: await addDisplayConversions(locals.env.DB, data.metrics, locals.settings.displayCurrency) };
};
