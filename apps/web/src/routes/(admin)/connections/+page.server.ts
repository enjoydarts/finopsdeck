import { revokeFirecrawlOAuth } from '$lib/server/firecrawl-oauth';
import { revokeScrapingBeeOAuth } from '$lib/server/scrapingbee-oauth';
import { readForm } from '$lib/server/forms';
import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { findProvider } from '$lib/providers';
import { sortedProviderCatalog } from '$lib/ui/provider-order';
import { connectionResourceCounts, connections } from '$lib/server/data';
import { enqueueConnection } from '$lib/server/collector';
import { revokeBird } from '$lib/server/bird-oauth';
import { isEmailOAuthId, revokeEmailOAuth } from '$lib/server/email-provider-oauth';
import { revokeDigitalOcean } from '$lib/server/digitalocean-oauth';
import { authorizeProvider, connectProvider } from '$lib/server/connection-setup';
import { outboundProviders } from '$lib/server/outbound-providers';
import { preserveBillingDayMarkers } from '$lib/server/billing-day-markers';
import { decryptCredentials } from '../../../../../../packages/core/src/security.ts';

export const load: PageServerLoad = async ({ locals, url }) => {
  const providerId = url.searchParams.get('provider');
  if (providerId && findProvider(providerId)) redirect(303, '/connections/new/' + encodeURIComponent(providerId));

  const db = locals.env.DB;
  const [activeConnections,resourceCounts,outbound] = await Promise.all([connections(db),connectionResourceCounts(db),db.prepare(`
    SELECT g.connection_id AS id, c.provider_id AS providerId
    FROM outbound_oauth_grants g JOIN connections c ON c.id = g.connection_id
  `).all<{ id: string; providerId: string }>()]);
  return {
    connections:activeConnections, resourceCounts,
    canAuthorizeProvider: locals.member?.role === 'owner',
    oauthActions: Object.fromEntries(outbound.results.filter(({providerId})=>outboundProviders.get(providerId)?.reconnect!==false)
      .map(({ id, providerId }) => [id, outboundProviders.get(providerId)?.setupAction ?? '?/oauth'])),
    oauthNewConnections: Object.fromEntries(outbound.results.filter(({providerId})=>outboundProviders.get(providerId)?.reconnect===false)
      .map(({id,providerId})=>[id,'/connections/new/'+encodeURIComponent(providerId)])),
    providers: sortedProviderCatalog(locals.locale)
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
    const [grant,,result] = await db.batch<{encrypted:string; provider_id:string}>([
      db.prepare(`SELECT k.encrypted,c.provider_id FROM credentials k JOIN connections c ON c.id=k.connection_id
        JOIN outbound_oauth_grants g ON g.connection_id=c.id WHERE c.id=?`).bind(id),
      preserveBillingDayMarkers(db,id),
      db.prepare('DELETE FROM connections WHERE id = ?').bind(id)
    ]);
    const encrypted = grant?.results?.[0]?.encrypted;
    if (!result.meta.changes) return fail(404, { error: 'error.connectionNotFound' as const });
    if (typeof encrypted === 'string') {
      const values = await decryptCredentials(locals.env.DATA_ENCRYPTION_KEY_V1, id, encrypted).catch(() => null);
      const provider = grant.results[0]!.provider_id;
      if (provider==='sumologic') return {success:'connections.outboundDisconnectLocal' as const};
      if (provider==='firecrawl'||provider==='scrapingbee') {
        const revoked = values && await (provider==='firecrawl' ? revokeFirecrawlOAuth(values) : revokeScrapingBeeOAuth(values));
        return { success: revoked ? 'connections.disconnected' as const : 'connections.outboundDisconnectLocal' as const };
      }
      if (isEmailOAuthId(provider)) {
        const revoked = values && await revokeEmailOAuth(provider,values);
        return { success: revoked ? 'connections.disconnected' as const : 'connections.outboundDisconnectLocal' as const };
      }
      if (grant.results[0]?.provider_id === 'bird') {
        const manageBird = !values || !await revokeBird(values);
        return { success: 'connections.disconnected' as const, manageBird };
      }
      if (values?.transport === 'github-app' && /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(values.organization ?? '')) {
        const manageGitHub = 'https://github.com/organizations/' + encodeURIComponent(values.organization!) + '/settings/installations';
        return { success: 'connections.disconnected' as const, manageGitHub };
      }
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
