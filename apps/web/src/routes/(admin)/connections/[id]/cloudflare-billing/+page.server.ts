import { error, fail } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { sessionCookie } from '$lib/server/auth';
import { cloudflareAccountReportSources, cloudflareBillingConnection, isRegistrarPageToken, runCloudflareBillingReport } from '$lib/server/cloudflare-billing-evidence';
import { isCloudflareZoneId, isCloudflareZoneToken, type CloudflareZoneOperation, type CloudflareZoneRequest } from '$lib/server/cloudflare-zone-review';
import { loadCloudflareNativeCycleForecast } from '$lib/server/cloudflare-native-cycle-forecast';
import { readForm } from '$lib/server/forms';
import {
  cloudflareBillingPageLimit, cloudflareBillingSourceHasPages
} from '../../../../../../../../packages/providers/cloudflare/billing-evidence.ts';
import { cloudflareZonePageLimit } from '../../../../../../../../packages/providers/cloudflare/zone-subscriptions.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({locals, params}) => {
  const connection = await cloudflareBillingConnection(locals.env.DB, params.id);
  if (!connection) error(404, t(locals.locale, 'error.connectionNotFound'));
  return {connection,cycle:await loadCloudflareNativeCycleForecast(locals.env.DB,new Date(),connection.id)};
};

function pageNumber(value:FormDataEntryValue|null) {
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : 0;
}

function zoneAction(operation:CloudflareZoneOperation) {
  return (async ({locals, params, request, cookies, url}) => {
    if (!locals.member || locals.member.role === 'viewer') error(403, t(locals.locale, 'error.forbidden'));
    if (url.search !== '?/' + operation) error(400, t(locals.locale, 'error.invalidForm'));
    const form = await readForm(request, locals.locale, 3072);
    const page = pageNumber(form.get('page'));
    const token = form.get('zoneToken');
    const zoneId = form.get('zoneId');
    let selection:CloudflareZoneRequest|undefined;
    if (isCloudflareZoneToken(token) && page >= 1 && page <= cloudflareZonePageLimit) {
      if (operation === 'readZone' && isCloudflareZoneId(zoneId) && [...form].length === 3) {
        selection = {operation,token,zoneId};
      } else if (operation === 'compareZone' && zoneId === null && [...form].length === 2) {
        selection = {operation,token};
      }
    }
    const source = 'zones' as const;
    if (!selection) return fail(400, {source,page:1,zoneOperation:operation,error:'cloudflareBilling.invalidRequest' as const});

    const result = await runCloudflareBillingReport(locals.env, params.id, source, page, {
      sessionToken:cookies.get(sessionCookie),memberId:locals.member.id,now:new Date(),signal:request.signal,zoneRequest:selection
    });
    if ('error' in result) {
      if (result.error === 'forbidden') error(403, t(locals.locale, 'error.forbidden'));
      const retryAt = result.retryAt === null ? undefined : new Date(result.retryAt).toISOString();
      const canRetry = !['unsupported_cursor','credentialsChanged','connectionNotFound'].includes(result.error);
      return fail(result.status, {source,page,zoneOperation:operation,error:result.error,retryAt,
        ...(canRetry && {zoneToken:selection.token,...(selection.operation === 'readZone' && {zoneId:selection.zoneId})})});
    }
    return {source,page,...result};
  }) satisfies Actions[string];
}

export const actions: Actions = {
  readZone: zoneAction('readZone'),
  compareZone: zoneAction('compareZone'),
  read: async ({locals, params, request, cookies, url}) => {
    if (!locals.member || locals.member.role === 'viewer') error(403, t(locals.locale, 'error.forbidden'));
    if (url.search !== '?/read') error(400, t(locals.locale, 'error.invalidForm'));
    const form = await readForm(request, locals.locale, 1024);
    const source = cloudflareAccountReportSources.find(value => value === form.get('source'));
    const page = pageNumber(form.get('page'));
    const cursor = form.get('cursor');
    const continuingRegistrar = source === 'registrar' && page > 1;
    const singleReview = source === 'r2' || source === 'cycle' || source === 'cycleOutcome';
    if (!source || !Number.isSafeInteger(page) || page < 1 || [...form].length !== (continuingRegistrar ? 3 : 2) ||
        (continuingRegistrar ? !isRegistrarPageToken(cursor) : cursor !== null) ||
        (source === 'zones' && page > cloudflareZonePageLimit) ||
        (singleReview && page !== 1) ||
        (source !== 'registrar' && source !== 'zones' && !singleReview &&
          (page > cloudflareBillingPageLimit || (!cloudflareBillingSourceHasPages(source) && page !== 1))) ||
        form.getAll('source').length !== 1 || form.getAll('page').length !== 1) {
      return fail(400, {error: 'cloudflareBilling.invalidRequest' as const});
    }

    const result = await runCloudflareBillingReport(locals.env, params.id, source, page, {
      sessionToken: cookies.get(sessionCookie), memberId: locals.member.id, now: new Date(), signal: request.signal,
      ...(typeof cursor === 'string' && {cursor})
    });
    if ('error' in result) {
      if (result.error === 'forbidden') error(403, t(locals.locale, 'error.forbidden'));
      const retryAt = result.retryAt === null ? undefined : new Date(result.retryAt).toISOString();
      return fail(result.status, {source, page, error: result.error, retryAt,
        ...(typeof cursor === 'string' && result.error !== 'unsupported_cursor' && {cursor})});
    }
    return {source, page, ...result};
  }
};
