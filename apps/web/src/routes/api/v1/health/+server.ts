import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getCollectionDiagnostics } from '$lib/server/collection-operations';

export const GET: RequestHandler = async ({ locals }) => {
  const { asOf, queue, collection } = await getCollectionDiagnostics(locals.env.DB);
  return json({ data: { queue, collection }, meta: { asOf } });
};
