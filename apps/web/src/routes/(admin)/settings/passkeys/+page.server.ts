import type { PageServerLoad } from './$types';
import { listPasskeys } from '$lib/server/passkeys';

export const load: PageServerLoad = async ({ locals, url }) => ({
  passkeys: await listPasskeys(locals.env.DB, url.origin)
});
