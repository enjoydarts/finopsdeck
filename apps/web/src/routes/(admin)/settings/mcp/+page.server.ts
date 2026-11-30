import { error, fail } from '@sveltejs/kit';
import { findAdmin } from '$lib/server/auth';
import { readForm } from '$lib/server/forms';
import { authorizationServer, hasOAuthStorage } from '$lib/server/mcp-oauth';
import type { Actions, PageServerLoad } from './$types';

async function helpers(env: Env, url: URL) {
  const admin = await findAdmin(env.DB);
  if (!hasOAuthStorage(env) || !admin || url.origin !== admin.canonicalOrigin) error(404);
  return (await authorizationServer(admin.canonicalOrigin)).getOAuthApi(env);
}

export const load: PageServerLoad = async ({ locals, url }) => {
  if (!hasOAuthStorage(locals.env)) return { enabled: false, clients: [] };
  const oauth = await helpers(locals.env, url);
  const { items } = await oauth.listClients({ limit: 25 });
  return { enabled: true, clients: items.map(({ clientId, clientName, redirectUris }) => ({ clientId, clientName, redirectUri: redirectUris[0] })) };
};

export const actions: Actions = {
  register: async ({ locals, request, url }) => {
    const form = await readForm(request, locals.locale);
    const clientName = form.get('name');
    const redirectUri = form.get('redirectUri');
    if (typeof clientName !== 'string' || !clientName.trim() || clientName.length > 80 ||
        typeof redirectUri !== 'string' || redirectUri.length > 1024 || !URL.canParse(redirectUri)) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    const callback = new URL(redirectUri);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(callback.hostname);
    if (callback.href !== redirectUri || callback.username || callback.password || redirectUri.includes('#') ||
        (callback.protocol !== 'https:' && !(loopback && callback.protocol === 'http:'))) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    const oauth = await helpers(locals.env, url);
    if ((await oauth.listClients({ limit: 25 })).items.length >= 25) return fail(429, { error: 'error.rateLimited' as const });
    const client = await oauth.createClient({ clientName: clientName.trim(), redirectUris: [redirectUri], tokenEndpointAuthMethod: 'none' });
    return { success: 'settings.saved' as const, clientId: client.clientId };
  },
  revoke: async ({ locals, request, url }) => {
    const clientId = (await readForm(request, locals.locale)).get('clientId');
    if (typeof clientId !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(clientId)) return fail(400, { error: 'error.invalidForm' as const });
    await (await helpers(locals.env, url)).deleteClient(clientId);
    return { success: 'settings.saved' as const };
  }
};
