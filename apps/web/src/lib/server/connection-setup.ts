import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { encryptCredentials } from '../../../../../packages/core/src/security.ts';
import { validateCredentials } from '../../../../../packages/plugin-sdk/src/http.ts';
import { expansionById } from '../../../../../packages/providers/expansion/definitions.ts';
import { findProvider } from '$lib/providers';
import { sessionCookie } from './auth';
import { validateAnthropicKey } from './anthropic-key-recovery';
import { enqueueConnection } from './collector';
import { connectionLimit } from './connection-limit.ts';
import { readForm } from './forms';
import { outboundProviders } from './outbound-providers';
import { githubLoginPattern } from '../../../../../packages/providers/github/billing.ts';
import { resolveVercelBillingScope } from '../../../../../packages/providers/vercel/billing.ts';
import { githubPersonalTokenErrors, verifyGitHubPersonalToken } from './github-personal';

export async function authorizeProvider({ request, locals, url, cookies }: RequestEvent, providerId: string) {
  const form = await readForm(request, locals.locale);
  const label = form.get('label');
  const id = form.get('connectionId');
  if (typeof label !== 'string' || label.length > 80 || (id !== null && (typeof id !== 'string' || id.length > 80))) {
    return fail(400, { error: 'error.invalidForm' as const });
  }
  const outbound = outboundProviders.get(providerId);
  const authorization = outbound?.authorize;
  if (!outbound || !authorization) return fail(400, { error: 'error.providerUnavailable' as const });
  let location;
  try {
    location = await authorization.start(locals.env, cookies.get(sessionCookie), url.origin, label, id ?? undefined);
  } catch {
    return fail(400, { error: outbound.failureKey });
  }
  redirect(303, location, { external: [authorization.origin] });
}

export async function connectProvider({ request, locals }: RequestEvent, expectedProvider?: string) {
  const form = await readForm(request, locals.locale);
  const providerId = expectedProvider ?? form.get('providerId');
  const label = form.get('label');
  const provider = typeof providerId === 'string' ? findProvider(providerId) : undefined;
  if (!provider) return fail(400, { error: 'error.providerUnavailable' as const });
  if (typeof label !== 'string' || label.trim().length > 80) return fail(400, { error: 'error.invalidForm' as const });

  let values: Record<string, string> = {};
  const githubScope = provider.id === 'github' ? form.get('githubScope') : null;
  if (githubScope !== null && githubScope !== 'personal') return fail(400,{error:'error.invalidForm' as const});
  const githubPersonal = githubScope === 'personal';
  if (provider.id === 'github' && form.has(githubPersonal ? 'organization' : 'username')) {
    return fail(400,{error:'error.invalidForm' as const});
  }
  const vercelScope = provider.id === 'vercel' ? form.get('vercelScope') : null;
  if (vercelScope !== null && vercelScope !== 'team') return fail(400,{error:'error.invalidForm' as const});
  const vercelTeam = vercelScope === 'team';
  if (provider.id === 'vercel' && form.has(vercelTeam ? 'organizationId' : 'teamId')) {
    return fail(400,{error:'error.invalidForm' as const});
  }
  const mistralScopes = provider.id === 'mistral' ? form.getAll('mistralScope') : [];
  if (mistralScopes.length && (mistralScopes.length !== 1 || mistralScopes[0] !== 'standard')) {
    return fail(400,{error:'error.invalidForm' as const});
  }
  const fields = provider.id === 'github' || provider.id === 'vercel'
    ? provider.connections.find(({id}) => id === (githubPersonal ? 'personal' : vercelTeam ? 'team' : 'api_token'))!.fields
    : provider.fields;
  for (const field of fields) {
    const submitted = form.get(field.id);
    const limit = field.format === 'pem' ? 16_384 : 4096;
    const value = field.format === 'pem' ? submitted instanceof File && submitted.size <= limit ? await submitted.text() : null : submitted;
    if (typeof value === 'string' && value.trim() && value.length <= limit) values[field.id] = value.trim();
    else if (field.required) return fail(400, { error: 'error.missingCredential' as const });
  }
  if (provider.id === 'cloudinary' && Boolean(values.provisioningAccountId) === Boolean(values.cloudName)) {
    return fail(400, { error: 'providerDashboard.cloudinaryScopeChoice' as const });
  }
  if (githubPersonal) {
    const access = await verifyGitHubPersonalToken(values);
    if (access.status !== 'ok') {
      const {status,error} = githubPersonalTokenErrors[access.status];
      return fail(status,{error});
    }
    values = access.credentials;
  } else if (provider.id === 'github' && !githubLoginPattern.test(values.organization ?? '')) {
    return fail(400, {error:'connections.failedCredential' as const});
  }
  if (provider.id === 'vercel') {
    try { validateCredentials(provider,values); resolveVercelBillingScope(values); }
    catch { return fail(400,{error:'connections.failedCredential' as const}); }
  }
  if (provider.id === 'mistral') {
    if (mistralScopes.length) values.mistralScope = 'standard';
    try { validateCredentials(provider,values); }
    catch { return fail(400,{error:'connections.failedCredential' as const}); }
  }
  if (expansionById.has(provider.id) || ['algolia','oci','aiven','mongodb_atlas','posthog','clickhouse_cloud','elastic_cloud','datadog','cloudinary','fal','moonshot','sendgrid','twilio'].includes(provider.id)) {
    try { validateCredentials(provider,values); }
    catch { return fail(400, {error:'connections.failedCredential' as const}); }
  }
  if (provider.id === 'anthropic') {
    const access = await validateAnthropicKey(values.apiKey!);
    if (access === 'denied') return fail(403,{error:'connections.anthropicReportingAccess' as const});
    if (access === 'throttled') return fail(429,{error:'connections.failedRateLimit' as const});
    if (access === 'unavailable') return fail(502,{error:'connections.failedUpstream' as const});
  }

  const env = locals.env;
  const id = crypto.randomUUID();
  const encrypted = await encryptCredentials(env.DATA_ENCRYPTION_KEY_V1, id, values);
  const now = Date.now();
  const [insert] = await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO connections (id, provider_id, label, status, created_at, due_at)
      SELECT ?, ?, ?, 'pending', ?, ? WHERE (SELECT COUNT(*) FROM connections) < ?
    `).bind(id, provider.id, label.trim() || provider.name, new Date(now).toISOString(), now, connectionLimit),
    env.DB.prepare('INSERT INTO credentials SELECT id, ? FROM connections WHERE id = ?').bind(encrypted, id)
  ]);
  if (!insert?.meta.changes) return fail(429, { error: 'error.rateLimited' as const });
  const queued = await enqueueConnection(env, id);
  return { success: queued === 'queued' ? 'connections.queued' as const : 'connections.connected' as const };
}
