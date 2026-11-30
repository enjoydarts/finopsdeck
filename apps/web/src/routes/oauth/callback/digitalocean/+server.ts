import { redirect } from '@sveltejs/kit';
import { sessionCookie } from '$lib/server/auth';
import { finishDigitalOcean } from '$lib/server/digitalocean-oauth';
import { enqueueConnection } from '$lib/server/collector';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, cookies, url }) => {
  let target;
  try {
    const id = await finishDigitalOcean(locals.env, cookies.get(sessionCookie), url);
    if (id) {
      await enqueueConnection(locals.env, id);
      target = '/connections/' + encodeURIComponent(id);
    } else {
      target = '/connections?provider=digitalocean&oauth=canceled';
    }
  } catch {
    target = '/connections?provider=digitalocean&oauth=failed';
  }
  redirect(303, target);
};
