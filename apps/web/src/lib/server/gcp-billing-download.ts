import {error,type RequestEvent} from '@sveltejs/kit';
import {z} from 'zod';
import {t} from '$lib/i18n';
import {isGcpBillingPartName} from './gcp-billing-format.ts';
import type {loadGcpBillingSource} from './gcp-billing-imports.ts';

export function gcpBillingDownload(loadSource:typeof loadGcpBillingSource) {
  return async ({params,locals,url}:Pick<RequestEvent<{id:string}>, 'params'|'locals'|'url'>) => {
    const [part,...extras] = url.searchParams.getAll('part');
    if (!part || extras.length || !isGcpBillingPartName(part)) error(400,t(locals.locale,'error.invalidForm'));
    const id = z.uuid().safeParse(params.id);
    if (!id.success) error(404,t(locals.locale,'error.notFound'));
    const file = await loadSource(locals.env.DB,id.data.toLowerCase(),part);
    if (!file) error(404,t(locals.locale,'error.notFound'));
    return new Response(file.source,{headers:{
      'content-type':'application/x-ndjson; charset=utf-8',
      'content-disposition':`attachment; filename="${part}"`,
      'cache-control':'private, no-store',
      'x-content-type-options':'nosniff'
    }});
  };
}
