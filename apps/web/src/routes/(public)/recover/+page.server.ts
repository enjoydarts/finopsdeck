import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
  if (locals.authenticated) redirect(303, '/');
  if (!locals.setupComplete) redirect(303, '/setup');
};
