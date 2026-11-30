import { error } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { findProvider, providerText } from '$lib/providers';
import { outboundProviders } from '$lib/server/outbound-providers';
import { authorizeProvider, connectProvider } from '$lib/server/connection-setup';
import { connectionGuides } from '$lib/server/connection-guides';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, params }) => {
  const provider = findProvider(params.provider);
  if (!provider) error(404, t(locals.locale, 'error.providerUnavailable'));
  const guide = connectionGuides.get(provider.id);
  const steps = guide?.steps.map((step) => {
    const [action, value, fieldId] = step;
    const vars = { value };
    switch (action) {
      case 'open': return t(locals.locale, 'connectionGuide.open', vars);
      case 'choose': return t(locals.locale, 'connectionGuide.choose', vars);
      case 'assign': return t(locals.locale, 'connectionGuide.assign', vars);
      case 'run': return t(locals.locale, 'connectionGuide.run', vars);
      case 'copy': {
        const field = provider.fields.find(({ id }) => id === fieldId)!;
        const values = { value, field: providerText(locals.locale, provider.id, field.labelKey) };
        return field.required ? t(locals.locale, 'connectionGuide.copy', values) : t(locals.locale, 'connectionGuide.optionalCopy', values);
      }
    }
  }) ?? [];

  return { provider, steps, guide: guide?.url ?? null, browserAuthorization: outboundProviders.has(provider.id) };
};

export const actions: Actions = {
  connect: (event) => connectProvider(event, event.params.provider),
  oauth: (event) => authorizeProvider(event, event.params.provider)
};
