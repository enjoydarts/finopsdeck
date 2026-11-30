import { redirect } from '@sveltejs/kit';
import { sessionCookie } from '$lib/server/auth';
import { enqueueConnection } from '$lib/server/collector';
import { finishGitHubInstall } from '$lib/server/github-app';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, cookies, url }) => {
  let id;
  try {
    id = await finishGitHubInstall(locals.env, cookies.get(sessionCookie), url);
  } catch {
    redirect(303, '/connections/new/github?oauth=failed');
  }
  if (!id) redirect(303, '/connections/new/github?oauth=canceled');
  // The connection stays due for the scheduler if the first queue send fails.
  await enqueueConnection(locals.env, id).catch(() => {});
  redirect(303, '/connections/' + encodeURIComponent(id));
};
