import {error} from '@sveltejs/kit';
import {z} from 'zod';
import {t} from '$lib/i18n';
import {loadFocusCostUsageSource} from '$lib/server/focus-cost-usage-imports';
import {hasWorkspacePermission} from '$lib/server/workspace-permissions';
import type {RequestHandler} from './$types';

export const GET: RequestHandler = async ({locals,params}) => {
  if (!hasWorkspacePermission(locals.member?.role,'admin')) error(403,t(locals.locale,'error.forbidden'));
  const id = z.uuidv4().safeParse(params.id);
  if (!id.success) error(404,t(locals.locale,'error.notFound'));
  const result = await loadFocusCostUsageSource(locals.env.DB,id.data.toLowerCase());
  if (result.state === 'stale') error(404,t(locals.locale,'error.notFound'));
  if (result.state === 'limit') error(413,t(locals.locale,'focusCostUsage.errorLimit'));
  if (result.state === 'invalid') error(409,t(locals.locale,'focusCostUsage.errorExport'));
  const extension = result.csvSafe ? 'csv' : 'txt';
  return new Response(result.source,{headers:{
    'content-type':result.contentType,
    'content-disposition':'attachment; filename="finopsdeck-focus-1.3-cost-and-usage.' + extension + '"',
    'cache-control':'private, no-store',
    'x-content-type-options':'nosniff'
  }});
};
