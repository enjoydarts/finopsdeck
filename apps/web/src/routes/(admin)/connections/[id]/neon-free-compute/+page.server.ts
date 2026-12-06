import { error } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { connection } from '$lib/server/data';
import { neonFreePageNumber, readNeonFreeCompute } from '$lib/server/neon-free-compute';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({locals,params,url}) => {
  const page = neonFreePageNumber(url.searchParams.get('page'));
  if (page === null || url.searchParams.getAll('page').length > 1) error(400,t(locals.locale,'error.invalidForm'));
  const selected = await connection(locals.env.DB,params.id);
  if (selected?.providerId !== 'neon') error(404,t(locals.locale,'error.connectionNotFound'));
  return {connection:{id:selected.id,label:selected.label},
    allowance:await readNeonFreeCompute(locals.env.DB,selected.id,new Date(),page)};
};
