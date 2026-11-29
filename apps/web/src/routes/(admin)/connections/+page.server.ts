import { readForm } from '$lib/server/forms';
import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { findProvider, providerCatalog } from '$lib/providers';
import { connections } from '$lib/server/data';
import { enqueueConnection } from '$lib/server/collector';
import { encryptCredentials } from '../../../../../../packages/core/src/security.ts';

export const load: PageServerLoad = async ({ locals }) => ({
  connections: await connections(locals.env.DB),
  providers: providerCatalog
});

export const actions: Actions = {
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
    const result = await locals.env.DB.prepare('DELETE FROM connections WHERE id = ?').bind(id).run();
    if (!result.meta.changes) return fail(404, { error: 'error.connectionNotFound' as const });
    return { success: 'connections.disconnected' as const };
  },
  pause: async ({ request, locals }) => {
    const id = (await readForm(request, locals.locale)).get('connectionId');
    if (typeof id !== 'string') return fail(400, { error: 'error.invalidForm' as const });
    const result = await locals.env.DB.prepare(`
      UPDATE connections SET status = 'paused',
        generation = generation + 1, lease_token = NULL, lease_until = NULL, due_at = ?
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
