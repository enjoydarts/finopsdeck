import { error } from '@sveltejs/kit';
import { t, type Locale } from '$lib/i18n';
import { connectionGuides, findProvider, providerText } from '$lib/providers';
import { outboundProviders } from '$lib/server/outbound-providers';
import { authorizeProvider, connectProvider } from '$lib/server/connection-setup';
import { loadProviderConnectionPreview } from '$lib/server/provider-connection-preview';
import {
  githubPersonalConnectionGuide, mistralStandardConnectionGuide, vercelTeamConnectionGuide
} from '../../../../../../../../packages/providers/src/connection-guides.ts';
import type { Actions, PageServerLoad } from './$types';

const githubScopeOptions = {
  name: 'connections.githubBillingScope',
  defaultLabel: 'connections.githubOrganizationScope',
  defaultScope: 'organization',
  defaultMethod: 'api_token',
  alternate: 'connections.githubPersonalScope',
  scope: 'personal',
  field: 'githubScope',
  guide: githubPersonalConnectionGuide,
  permissions: (locale: Locale) => t(locale, 'connections.githubPersonalAccess')
} as const;

const vercelScopeOptions = {
  name: 'connections.vercelBillingScope',
  defaultLabel: 'connections.vercelOrganizationScope',
  defaultScope: 'organization',
  defaultMethod: 'api_token',
  alternate: 'connections.vercelTeamScope',
  scope: 'team',
  field: 'vercelScope',
  guide: vercelTeamConnectionGuide,
  permissions: (locale: Locale) => t(locale, 'connections.vercelTeamAccess')
} as const;

const mistralScopeOptions = {
  name: 'connections.mistralConnectionProfile',
  defaultLabel: 'connections.mistralEnterpriseProfile',
  defaultScope: 'enterprise',
  defaultMethod: 'api_key',
  alternate: 'connections.mistralStandardProfile',
  scope: 'standard',
  field: 'mistralScope',
  guide: mistralStandardConnectionGuide,
  permissions: (locale: Locale) => t(locale, 'connections.mistralStandardAccess')
} as const;

export const load: PageServerLoad = async ({ locals, params, url }) => {
  const provider = findProvider(params.provider);
  if (!provider) error(404, t(locals.locale, 'error.providerUnavailable'));
  const { locale } = locals;
  const options = provider.id === 'github' ? githubScopeOptions
    : provider.id === 'vercel' ? vercelScopeOptions
      : provider.id === 'mistral' ? mistralScopeOptions : null;
  const alternate = options?.scope === url.searchParams.get('scope') ? options : null;
  const connectionMethods = options
    ? provider.connections.filter(method => method.id === (alternate?.scope ?? options.defaultMethod))
    : provider.connections;
  const methodFields = options ? connectionMethods[0]!.fields : provider.fields;
  const fields = methodFields.map(field => ({
    ...field,
    label: alternate?.scope === 'standard' && field.id === 'apiKey'
      ? t(locale, 'connections.mistralStandardProfile')
      : providerText(locale, provider.id, field.labelKey)
  }));
  const guide = alternate?.guide ?? connectionGuides.get(provider.id);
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
        const values = { value, field: field.label };
        if (field.format === 'pem') return [t(locals.locale, 'connectionGuide.upload', values)];
        return [field.required ? t(locals.locale, 'connectionGuide.copy', values) : t(locals.locale, 'connectionGuide.optionalCopy', values)];
      }
    }
  }) ?? [];

  const outbound = alternate ? undefined : outboundProviders.get(provider.id);
  const client = outbound?.configuredClient;
  const setupFields=fields.filter(({id})=>outbound?.setupFields?.includes(id)).map(field=>({...field,maxLength:80}));
  const browserAuthorization = locals.member?.role === 'owner' && outbound ? {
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
  const preview = await loadProviderConnectionPreview(locals.env.DB,provider.id,alternate?.scope);
  const { id, synthetic, metrics } = provider;
  const scopeOptions = options ? {
    label: t(locale, options.name),
    links: [
      { href: '?scope=' + options.defaultScope, label: t(locale, options.defaultLabel), current: !alternate },
      { href: '?scope=' + options.scope, label: t(locale, options.alternate), current: Boolean(alternate) }
    ]
  } : null;
  const credentialScope = alternate ? { name: alternate.field, value: alternate.scope } : null;
  return {
    provider: {id,fields,synthetic,metrics,connections:connectionMethods.map(({id,kind,docsUrl})=>({id,kind,docsUrl}))},
    steps, guide: guide?.url ?? null, browserAuthorization, feedback, preview, scopeOptions, credentialScope,
    credentialPermissions: alternate?.permissions(locale)
  };
};

export const actions: Actions = {
  connect: (event) => connectProvider(event, event.params.provider),
  oauth: (event) => authorizeProvider(event, event.params.provider)
};
