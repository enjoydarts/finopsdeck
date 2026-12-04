import { error, fail } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { sessionCookie } from '$lib/server/auth';
import { cloudflareBillingConnection, runCloudflareBillingReport } from '$lib/server/cloudflare-billing-evidence';
import { readForm } from '$lib/server/forms';
import {
  cloudflareBillingPageLimit, cloudflareBillingSourceHasPages, cloudflareBillingSources
} from '../../../../../../../../packages/providers/cloudflare/billing-evidence.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({locals, params}) => {
  const connection = await cloudflareBillingConnection(locals.env.DB, params.id);
  if (!connection) error(404, t(locals.locale, 'error.connectionNotFound'));
  return {connection};
};

export const actions: Actions = {
  read: async ({locals, params, request, cookies, url}) => {
    if (!locals.member || locals.member.role === 'viewer') error(403, t(locals.locale, 'error.forbidden'));
    if (url.search !== '?/read') error(400, t(locals.locale, 'error.invalidForm'));
    const form = await readForm(request, locals.locale, 1024);
    const source = cloudflareBillingSources.find(value => value === form.get('source'));
    const pageField = form.get('page');
    const page = typeof pageField === 'string' && /^[1-9]\d*$/.test(pageField) ? Number(pageField) : 0;
    if ([...form].length !== 2 || !source || page < 1 || page > cloudflareBillingPageLimit ||
        (!cloudflareBillingSourceHasPages(source) && page !== 1)) {
      return fail(400, {error: 'cloudflareBilling.invalidRequest' as const});
    }

    const result = await runCloudflareBillingReport(locals.env, params.id, source, page, {
      sessionToken: cookies.get(sessionCookie), memberId: locals.member.id, now: new Date(), signal: request.signal
    });
    if ('error' in result) {
      if (result.error === 'forbidden') error(403, t(locals.locale, 'error.forbidden'));
      const retryAt = result.retryAt === null ? undefined : new Date(result.retryAt).toISOString();
      return fail(result.status, {source, page, error: result.error, retryAt});
    }
    return {source, page, ...result};
  }
};
