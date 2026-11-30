<script lang="ts">
  import { page } from '$app/state';
  import { t } from '$lib/i18n';
  import { providerText } from '$lib/providers';
  import ProviderLogo from '$lib/ui/ProviderLogo.svelte';
  import { authKeys, capabilityKeys, categoryKeys, lookup, providerName, verificationLevelKeys } from '$lib/ui/measurements';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  let locale = $derived(data.locale);
  const verificationLabels = {beta:'providers.partialVerification',experimental:'connections.fixtureTested'} as const;
  let query = $derived(page.url.searchParams.get('q')?.slice(0, 100) ?? '');
  let category = $derived(page.url.searchParams.get('category') ?? '');
  let capability = $derived(page.url.searchParams.get('capability') ?? '');
  let auth = $derived(page.url.searchParams.get('auth') ?? '');
  let categories = $derived([...new Set(data.providers.map((provider) => provider.category))]);
  let capabilities = $derived([...new Set(data.providers.flatMap((provider) => provider.capabilities))]);
  let authMethods = $derived([...new Set(data.providers.flatMap((provider) => provider.connections.map((item) => item.kind)))]);

  let results = $derived.by(() => {
    const search = query.trim().toLocaleLowerCase(locale);
    return data.providers.filter((provider) => {
      if (category && provider.category !== category) return false;
      if (capability && !provider.capabilities.some((item) => item === capability)) return false;
      if (auth === 'browser' && !data.browserProviders.includes(provider.id)) return false;
      if (auth && auth !== 'browser' && !provider.connections.some((item) => item.kind === auth)) return false;
      return !search || [providerName(locale, provider.id), provider.id, providerText(locale, provider.id, 'description')]
        .some((value) => value.toLocaleLowerCase(locale).includes(search));
    });
  });
</script>

<svelte:head>
  <title>{t(locale, 'providers.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale, 'providers.title')}</h1>
    <p class="page-description">{t(locale, 'providers.description')}</p>
  </div>
</header>

<form class="panel filter-bar provider-filters" action="/providers" method="GET" aria-label={t(locale, 'common.filters')}>
  <label class="field">
    <span>{t(locale, 'common.search')}</span>
    <input type="search" name="q" value={query} maxlength="100" />
  </label>
  <label class="field">
    <span>{t(locale, 'providers.category')}</span>
    <select name="category" value={category}>
      <option value="">{t(locale, 'providers.allCategories')}</option>
      {#each categories as item (item)}
        {@const label = lookup(categoryKeys, item)}
        <option value={item}>{label ? t(locale, label) : item}</option>
      {/each}
    </select>
  </label>
  <label class="field">
    <span>{t(locale, 'providers.capability')}</span>
    <select name="capability" value={capability}>
      <option value="">{t(locale, 'providers.allCapabilities')}</option>
      {#each capabilities as item (item)}
        <option value={item}>{t(locale, capabilityKeys[item])}</option>
      {/each}
    </select>
  </label>
  <label class="field">
    <span>{t(locale, 'providers.auth')}</span>
    <select name="auth" value={auth}>
      <option value="">{t(locale, 'providers.allAuth')}</option>
      {#if data.browserProviders.length}
        <option value="browser">{t(locale, 'providers.browserAuthorization')}</option>
      {/if}
      {#each authMethods as item (item)}
        <option value={item}>{t(locale, authKeys[item])}</option>
      {/each}
    </select>
  </label>
  <button class="button button-secondary" type="submit">{t(locale, 'common.apply')}</button>
</form>

{#if results.length}
  <ul class="provider-grid">
    {#each results as provider (provider.id)}
      {@const categoryKey = lookup(categoryKeys, provider.category)}
      {@const verificationKey = lookup(verificationLabels, data.verification[provider.id] ?? '')}
      {@const levelKey = lookup(verificationLevelKeys, data.verification[provider.id] ?? '')}
      {@const configured = data.configured.includes(provider.id)}
      {@const description = providerText(locale,provider.id,'description')}
      <li class="panel provider-card provider-catalog-card">
        <div class="provider-card-heading">
          <div class="provider-identity">
            <ProviderLogo providerId={provider.id} />
            <div>
              <p class="provider-category">{categoryKey ? t(locale, categoryKey) : provider.category}</p>
              <h2>{providerName(locale, provider.id)}</h2>
            </div>
          </div>
          <div class="tag-group flex flex-wrap items-start gap-1.5">
            <span class={['tag',provider.synthetic ? 'tag-synthetic' : configured ? 'tag-good' : 'tag-neutral']}
              title={t(locale,provider.synthetic ? 'connections.syntheticNotice' : verificationKey ?? 'connections.fixtureTested')}>
              {t(locale,provider.synthetic ? 'connections.synthetic' : configured ? 'providers.hasConnection' : 'providers.connectable')}
            </span>
            {#if levelKey && !provider.synthetic}
              <span class="tag tag-neutral">{t(locale,levelKey)}</span>
            {/if}
          </div>
        </div>
        <p class="provider-description" title={description}>{description}</p>
        <div class="tag-group flex flex-wrap items-start gap-1.5">
          {#each provider.capabilities as item (item)}
            <span class="tag tag-neutral">{t(locale, capabilityKeys[item])}</span>
          {/each}
        </div>
        <div class="provider-card-links">
          <a class="button button-secondary button-compact" href={'/connections/new/' + encodeURIComponent(provider.id)}>
            {t(locale, 'providers.openConnection')}
          </a>
          {#if provider.docsUrl}
            <a href={provider.docsUrl} rel="noreferrer">{t(locale, 'common.docs')}</a>
          {/if}
        </div>
      </li>
    {/each}
  </ul>
{:else}
  <p class="panel panel-empty">{t(locale, 'providers.filterEmpty')}</p>
{/if}
