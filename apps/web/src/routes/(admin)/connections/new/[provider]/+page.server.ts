import { error } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { connectionGuides, findProvider, providerText } from '$lib/providers';
import { outboundProviders } from '$lib/server/outbound-providers';
import { authorizeProvider, connectProvider } from '$lib/server/connection-setup';
import { loadProviderConnectionPreview } from '$lib/server/provider-connection-preview';
import { githubPersonalConnectionGuide } from '../../../../../../../../packages/providers/src/connection-guides.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, url }) => {
  const provider = findProvider(params.provider);
  if (!provider) error(404, t(locals.locale, 'error.providerUnavailable'));
  const githubScope = provider.id === 'github' ? (url.searchParams.get('scope') === 'personal' ? 'personal' : 'organization') : null;
  const personal = githubScope === 'personal';
  const connectionMethods = githubScope
    ? provider.connections.filter(method => method.id === (personal ? 'personal' : 'api_token'))
    : provider.connections;
  const fields = githubScope ? connectionMethods[0]!.fields : provider.fields;
  const guide = personal ? githubPersonalConnectionGuide : connectionGuides.get(provider.id);
  const steps = guide?.steps.map<[text: string, code?: string]>((step) => {
    const [action, value, fieldId] = step;
    const vars = { value };
    switch (action) {
      case 'open': return [t(locals.locale, 'connectionGuide.open', vars)];
      case 'choose': return [t(locals.locale, 'connectionGuide.choose', vars)];
      case 'assign': return [t(locals.locale, 'connectionGuide.assign', vars)];
      case 'run': return [t(locals.locale, 'connectionGuide.run', vars)];
      case 'policy': return [t(locals.locale, 'connectionGuide.policy'), value];
      case 'copy': {
        const field = fields.find(({ id }) => id === fieldId)!;
        const values = { value, field: providerText(locals.locale, provider.id, field.labelKey) };
        if (field.format === 'pem') return [t(locals.locale, 'connectionGuide.upload', values)];
        return [field.required ? t(locals.locale, 'connectionGuide.copy', values) : t(locals.locale, 'connectionGuide.optionalCopy', values)];
      }
    }
  }) ?? [];

  const outbound = personal ? undefined : outboundProviders.get(provider.id);
  const client = outbound?.configuredClient;
  const setupFields=fields.filter(({id})=>outbound?.setupFields?.includes(id)).map(field=>({
    ...field,label:providerText(locals.locale,provider.id,field.labelKey),maxLength:80
  }));
  const browserAuthorization = outbound ? {
    action: outbound.setupAction ?? '?/oauth',
    description: t(locals.locale, outbound.setupDescriptionKey),
    fields: [...setupFields,...(client ? [
      {id:'oauthClientId',label:t(locals.locale,'connections.oauthClientId'),kind:'text' as const,required:true,maxLength:128},
      {id:'oauthClientSecret',label:t(locals.locale,client==='confidential'?'connections.oauthClientSecret':'connections.oauthOptionalClientSecret'),
        kind:'secret' as const,required:client==='confidential',maxLength:4096}
    ] : [])],
    redirectUri: client ? url.origin+'/oauth/callback/'+provider.id : null,
    guide: outbound.setupGuide ?? null
  } : null;
  const oauth = url.searchParams.get('oauth');
  const feedback = outbound && oauth === 'failed' ? { status: 'alert', message: t(locals.locale, outbound.failureKey) }
    : outbound && oauth === 'canceled' ? { status: 'status', message: t(locals.locale, outbound.canceledKey) }
      : provider.id === 'firecrawl' && oauth === 'previous-grant-active'
        ? { status: 'alert', message: t(locals.locale, 'connections.firecrawlPreviousGrantActive') } : null;
  const preview = await loadProviderConnectionPreview(locals.env.DB,provider.id,githubScope ?? undefined);
  const { id, synthetic, metrics } = provider;
  return {
    provider: {id,fields,synthetic,metrics,connections:connectionMethods.map(({id,kind,docsUrl})=>({id,kind,docsUrl}))},
    steps, guide: guide?.url ?? null, browserAuthorization, feedback, preview, githubScope
  };
};

export const actions: Actions = {
  connect: (event) => connectProvider(event, event.params.provider),
  oauth: (event) => authorizeProvider(event, event.params.provider)
};
