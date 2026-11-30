import { readForm } from '$lib/server/forms';
import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { findProvider, providerCatalog } from '$lib/providers';
import { connections } from '$lib/server/data';
import { enqueueConnection } from '$lib/server/collector';
import { revokeDigitalOcean } from '$lib/server/digitalocean-oauth';
import { authorizeProvider, connectProvider } from '$lib/server/connection-setup';
import { decryptCredentials } from '../../../../../../packages/core/src/security.ts';

export const load: PageServerLoad = async ({ locals, url }) => {
  const providerId = url.searchParams.get('provider');
  if (providerId && findProvider(providerId)) redirect(303, '/connections/new/' + encodeURIComponent(providerId));

  return {
    connections: await connections(locals.env.DB),
    oauthIds: (await locals.env.DB.prepare('SELECT connection_id AS id FROM outbound_oauth_grants LIMIT 100').all<{ id: string }>()).results.map(row => row.id),
    providers: providerCatalog
  };
};

export const actions: Actions = {
  oauth: (event) => authorizeProvider(event, 'digitalocean'),
  connect: (event) => connectProvider(event),
  collect: async ({ request, locals }) => {
    const id = (await readForm(request, locals.locale)).get('connectionId');
    if (typeof id !== 'string') return fail(400, { error: 'error.invalidForm' as const });
    const result = await enqueueConnection(locals.env, id, true);
    if (result === 'budget') return fail(429, { error: 'error.rateLimited' as const });
    if (result !== 'queued') return fail(409, { error: 'error.conflict' as const });
    return { success: 'connections.queued' as const };
  },
  disconnect: async ({ request, locals }) => {
    const id = (await readForm(request, locals.locale)).get('connectionId');
    if (typeof id !== 'string') return fail(400, { error: 'error.invalidForm' as const });
    const db = locals.env.DB;
    // Capture the locally revoked grant inside the same transaction as connection removal.
    const [grant, result] = await db.batch<{encrypted:string}>([
      db.prepare(`SELECT encrypted FROM credentials WHERE connection_id=? AND EXISTS
        (SELECT 1 FROM outbound_oauth_grants WHERE connection_id=?)`).bind(id,id),
      db.prepare('DELETE FROM connections WHERE id = ?').bind(id)
    ]);
    const encrypted = grant?.results?.[0]?.encrypted;
    if (!result.meta.changes) return fail(404, { error: 'error.connectionNotFound' as const });
    if (typeof encrypted === 'string') {
      const values = await decryptCredentials(locals.env.DATA_ENCRYPTION_KEY_V1, id, encrypted).catch(() => null);
      if (!values || !await revokeDigitalOcean(values)) return { success: 'connections.disconnected' as const, manageGrant:true };
    }
    return { success: 'connections.disconnected' as const };
  },
  pause: async ({ request, locals }) => {
    const id = (await readForm(request, locals.locale)).get('connectionId');
    if (typeof id !== 'string') return fail(400, { error: 'error.invalidForm' as const });
    const result = await locals.env.DB.prepare(`
      UPDATE connections SET status = 'paused',
        generation = generation + 1, lease_token = NULL, lease_until = NULL, due_at = ?,
        collection_cursor = NULL, collection_started_at = NULL
      WHERE id = ?
    `).bind(Date.now(), id).run();
    if (!result.meta.changes) return fail(404, { error: 'error.connectionNotFound' as const });
    return { success: 'connections.paused' as const };
  },
  resume: async ({ request, locals }) => {
    const id = (await readForm(request, locals.locale)).get('connectionId');
    if (typeof id !== 'string') return fail(400, { error: 'error.invalidForm' as const });
    const result = await locals.env.DB.prepare(
      "UPDATE connections SET status = 'pending', due_at = ? WHERE id = ? AND status = 'paused'"
    ).bind(Date.now(), id).run();
    if (!result.meta.changes) return fail(404, { error: 'error.connectionNotFound' as const });
    await enqueueConnection(locals.env, id);
    return { success: 'connections.resumed' as const };
  }
};
