import {error} from '@sveltejs/kit';
import {z} from 'zod';
import {t} from '$lib/i18n';
import {isGcpBillingPartName} from '$lib/server/gcp-billing-format';
import {loadGcpBillingSource} from '$lib/server/gcp-billing-imports';
import type {RequestHandler} from './$types';

export const GET:RequestHandler = async ({params,locals,url}) => {
  const [part,...extras] = url.searchParams.getAll('part');
  if (!part || extras.length || !isGcpBillingPartName(part)) error(400,t(locals.locale,'error.invalidForm'));
  const id = z.uuid().safeParse(params.id);
  if (!id.success) error(404,t(locals.locale,'error.notFound'));
  const file = await loadGcpBillingSource(locals.env.DB,id.data.toLowerCase(),part);
  if (!file) error(404,t(locals.locale,'error.notFound'));
  return new Response(file.source,{headers:{
    'content-type':'application/x-ndjson; charset=utf-8',
    'content-disposition':`attachment; filename="${part}"`,
    'cache-control':'private, no-store',
    'x-content-type-options':'nosniff'
  }});
};
