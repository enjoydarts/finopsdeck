import { error, redirect } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { findProvider } from '$lib/providers';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({locals,params,url}) => {
  if (!findProvider(params.provider)) error(404,t(locals.locale,'error.notFound'));
  redirect(308,'/dashboards/' + encodeURIComponent(params.provider) + url.search);
};
