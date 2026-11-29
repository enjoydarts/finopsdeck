import type { PageServerLoad } from './$types';
import { loadMeasurements } from '$lib/server/measurements';

export const load: PageServerLoad = ({ locals, url }) =>
  loadMeasurements(locals.env.DB, locals.settings.timeZone, url.searchParams, 'usage');
