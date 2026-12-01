import { redirect } from '@sveltejs/kit';
import { sessionCookie } from '$lib/server/auth';
import { finishBird } from '$lib/server/bird-oauth';
import { enqueueConnection } from '$lib/server/collector';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, cookies, url }) => {
  let id;
  try {
    id = await finishBird(locals.env, cookies.get(sessionCookie), url);
  } catch {
    redirect(303, '/connections/new/bird?oauth=failed');
  }
  if (!id) redirect(303, '/connections/new/bird?oauth=canceled');
  await enqueueConnection(locals.env, id);
  redirect(303, '/connections/' + encodeURIComponent(id));
};
