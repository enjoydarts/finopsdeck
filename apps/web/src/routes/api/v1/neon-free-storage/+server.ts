import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { t } from '$lib/i18n';
import { neonFreeComputeScope, neonFreePageNumber } from '$lib/server/neon-free-compute';
import { readNeonFreeStorage } from '$lib/server/neon-free-storage';

export const GET: RequestHandler = async ({locals,url}) => {
  const query = url.searchParams;
  const page = neonFreePageNumber(query.get('page'));
  const selected = neonFreeComputeScope.safeParse({connectionId:query.get('connectionId'),page});
  if (!selected.success || query.size !== (query.has('page') ? 2 : 1)) {
    return json({error:{code:'invalid_input',message:t(locals.locale,'error.invalidForm')}},{status:400});
  }
  const now = new Date();
  const data = await readNeonFreeStorage(locals.env.DB,selected.data.connectionId.toLowerCase(),now,selected.data.page);
  return json({data,meta:{asOf:now.toISOString()}});
};
