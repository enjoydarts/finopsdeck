import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { deleteSession } from '$lib/server/auth';

export const POST: RequestHandler = async ({ locals, cookies, url }) => {
  await deleteSession(locals.env.DB, cookies, url.protocol === 'https:');
  redirect(303, '/login');
};
