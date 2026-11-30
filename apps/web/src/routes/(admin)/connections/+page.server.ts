import { readForm } from '$lib/server/forms';
import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { findProvider, providerCatalog } from '$lib/providers';
import { connections } from '$lib/server/data';
import { enqueueConnection } from '$lib/server/collector';
import { beginDigitalOcean, revokeDigitalOcean } from '$lib/server/digitalocean-oauth';
import { sessionCookie } from '$lib/server/auth';
import { decryptCredentials, encryptCredentials } from '../../../../../../packages/core/src/security.ts';

export const load: PageServerLoad = async ({ locals }) => ({
  connections: await connections(locals.env.DB),
  oauthIds: (await locals.env.DB.prepare('SELECT connection_id AS id FROM outbound_oauth_grants LIMIT 100').all<{ id:string }>()).results.map(row => row.id),
  providers: providerCatalog
});

export const actions: Actions = {
  oauth: async ({request, locals, url, cookies}) => {
    const form = await readForm(request, locals.locale);
    const label = form.get('label');
    const id = form.get('connectionId');
    if (typeof label !== 'string' || label.length > 80 || (id !== null && (typeof id !== 'string' || id.length > 80))) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    let authorization;
    try {
      authorization = await beginDigitalOcean(locals.env, cookies.get(sessionCookie), url.origin, label, id ?? undefined);
    } catch {
      return fail(400, { error: 'connections.oauthFailed' as const });
    }
    redirect(303, authorization);
  },
  connect: async ({ request, locals }) => {
    const form = await readForm(request, locals.locale);
    const providerId = form.get('providerId');
    const label = form.get('label');
    const provider = typeof providerId === 'string' ? findProvider(providerId) : undefined;
    if (!provider) return fail(400, { error: 'error.providerUnavailable' as const });
    if (typeof label !== 'string' || label.trim().length > 80) return fail(400, { error: 'error.invalidForm' as const });

    const values: Record<string, string> = {};
    for (const field of provider.fields) {
      const value = form.get(field.id);
      if (typeof value === 'string' && value.trim() && value.length <= 4096) values[field.id] = value.trim();
      else if (field.required) return fail(400, { error: 'error.missingCredential' as const });
    }
    const env = locals.env;
    const id = crypto.randomUUID();
    const encrypted = await encryptCredentials(env.DATA_ENCRYPTION_KEY_V1, id, values);
    const now = Date.now();
    const [insert] = await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO connections (id, provider_id, label, status, created_at, due_at)
        SELECT ?, ?, ?, 'pending', ?, ? WHERE (SELECT COUNT(*) FROM connections) < 100
      `).bind(id, provider.id, label.trim() || provider.name, new Date(now).toISOString(), now),
      env.DB.prepare('INSERT INTO credentials SELECT id, ? FROM connections WHERE id = ?').bind(encrypted, id)
    ]);
    if (!insert?.meta.changes) return fail(429, { error: 'error.rateLimited' as const });
    const queued = await enqueueConnection(env, id);
    return { success: queued === 'queued' ? 'connections.queued' as const : 'connections.connected' as const };
  },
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
