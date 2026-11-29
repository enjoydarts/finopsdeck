import type { PageServerLoad } from './$types';
import { dashboard } from '$lib/server/data';

export const load: PageServerLoad = ({ locals }) => dashboard(locals.env.DB);
