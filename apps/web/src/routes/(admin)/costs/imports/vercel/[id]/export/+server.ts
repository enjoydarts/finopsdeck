import {error} from '@sveltejs/kit';
import {z} from 'zod';
import {t} from '$lib/i18n';
import {loadVercelUsageSource} from '$lib/server/vercel-cli-usage-imports';
import type {RequestHandler} from './$types';

export const GET:RequestHandler = async ({params,locals}) => {
  const id = z.uuid().safeParse(params.id);
  if (!id.success) error(404,t(locals.locale,'error.notFound'));
  const source = await loadVercelUsageSource(locals.env.DB,id.data.toLowerCase());
  if (source === null) error(404,t(locals.locale,'error.notFound'));
  return new Response(source,{headers:{
    'content-type':'application/json; charset=utf-8',
    'content-disposition':'attachment; filename="vercel-billing-usage.json"',
    'cache-control':'private, no-store',
    'x-content-type-options':'nosniff'
  }});
};
