import { redirect } from '@sveltejs/kit';
import { sessionCookie } from '$lib/server/auth';
import { registerGitHubApp } from '$lib/server/github-app';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, cookies, url }) => {
  let target;
  try {
    target = await registerGitHubApp(locals.env, cookies.get(sessionCookie), url);
  } catch {
    redirect(303, '/connections/new/github?oauth=failed');
  }
  if (!target) redirect(303, '/connections/new/github?oauth=canceled');
  redirect(303, target, { external: ['https://github.com'] });
};
