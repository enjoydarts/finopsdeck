<script lang="ts">
  import { t } from '$lib/i18n';
  import { providerText } from '$lib/providers';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import ProviderConnectionDisclosure from '$lib/ui/ProviderConnectionDisclosure.svelte';
  import ProviderLogo from '$lib/ui/ProviderLogo.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let locale = $derived(data.locale);
  let provider = $derived(data.provider);
  let name = $derived(providerText(locale, provider.id, 'name'));
</script>

<svelte:head>
  <title>{name} · {t(locale, 'providers.openConnection')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header connection-page-heading">
  <div>
    <a class="back-link" href="/connections">{t(locale, 'nav.connections')}</a>
    <div class="provider-identity">
      <ProviderLogo providerId={provider.id} size="large" />
      <div>
        <h1>{name}</h1>
        <p class="page-description">{providerText(locale, provider.id, 'description')}</p>
      </div>
    </div>
  </div>
  <a class="button button-secondary" href="#connect-provider-heading">{t(locale, 'providers.openConnection')}</a>
</header>

{#if data.scopeOptions}
  <nav class="provider-nav" aria-label={data.scopeOptions.label}>
    {#each data.scopeOptions.links as scope (scope.href)}
      <a href={scope.href} aria-current={scope.current ? 'page' : undefined}>{scope.label}</a>
    {/each}
  </nav>
{/if}

<FormFeedback {locale} feedback={form} />
{#if data.feedback}
  <p role={data.feedback.status}>{data.feedback.message}</p>
{/if}

<div class="split-grid">
  {#if data.preview}
    <ProviderConnectionDisclosure preview={data.preview} {provider} {locale}
      timeZone={data.settings.timeZone} browserAuthorization={Boolean(data.browserAuthorization)}
      permissions={data.credentialPermissions} />
  {:else}
    <section class="panel form-panel" aria-labelledby="provider-metrics-heading">
      <h2 id="provider-metrics-heading">{t(locale, 'connectionGuide.collectedData')}</h2>
      <ul class="list-disc space-y-1 pl-5">
        {#each provider.metrics as metric (metric.id)}
          <li>{providerText(locale, provider.id, metric.id)}</li>
        {/each}
      </ul>
      {#if provider.synthetic}
        <p>{t(locale, 'connections.syntheticDescription')}</p>
      {/if}
    </section>
  {/if}

  <section class="panel form-panel" aria-labelledby="connect-provider-heading">
    <h2 id="connect-provider-heading" class="scroll-mt-20" tabindex="-1">{t(locale, 'providers.openConnection')}</h2>

    {#if data.browserAuthorization}
      <form method="POST" action={data.browserAuthorization.action} class="stack-form">
        <p>{data.browserAuthorization.description}</p>
        {#if data.browserAuthorization.redirectUri}
          <div>
            <p>{t(locale, 'connections.oauthRedirect')}</p>
            <code class="break-all">{data.browserAuthorization.redirectUri}</code>
          </div>
        {/if}
        {#if data.browserAuthorization.guide}
          <p><a href={data.browserAuthorization.guide} rel="noreferrer" target="_blank">{t(locale, 'connectionGuide.reference')}</a></p>
        {/if}
        <label class="field">
          <span>{t(locale, 'connections.label')}</span>
          <input name="label" type="text" maxlength="80" value={name} autocomplete="off" required />
        </label>
        {#each data.browserAuthorization.fields as field (field.id)}
          <label class="field">
            <span>{field.label}</span>
            <input name={field.id} type={field.kind === 'secret' ? 'password' : 'text'} maxlength={field.maxLength}
              spellcheck="false" autocomplete={field.kind === 'secret' ? 'new-password' : 'off'} required={field.required} />
          </label>
        {/each}
        <div>
          <button type="submit" class="button button-primary">{t(locale, 'connections.authorizeProvider', { provider: name })}</button>
        </div>
      </form>
    {/if}

    {#snippet credentials()}
      {#if provider.fields.length}
        <ol class="list-decimal space-y-2 pl-5" id="credential-steps">
          {#each data.steps as entry (entry)}
            {@const [step, code] = entry}
            <li>
              {step}
              {#if code}<pre class="mt-1 overflow-x-auto text-sm"><code>{code}</code></pre>{/if}
            </li>
          {/each}
        </ol>
        {#if data.guide}
          <p><a href={data.guide} rel="noreferrer" target="_blank">{t(locale, 'connectionGuide.reference')}</a></p>
        {/if}
      {/if}

      <form method="POST" action={data.credentialScope ? '?/connect&scope=' + data.credentialScope.value : '?/connect'} class="stack-form"
        enctype={provider.fields.some(field => field.format === 'pem') ? 'multipart/form-data' : undefined}>
        {#if data.credentialScope}
          <input type="hidden" name={data.credentialScope.name} value={data.credentialScope.value} />
        {/if}
        <label class="field">
          <span>{t(locale, 'connections.label')}</span>
          <input name="label" type="text" maxlength="80" value={name} autocomplete="off" required />
        </label>
        {#if provider.fields.length}
          {#key data.credentialScope?.value}
            <fieldset class="credential-fields">
              <legend>{t(locale, 'connections.credentials')}</legend>
              {#each provider.fields as field (field.id)}
                <label class="field">
                  <span>{field.label}</span>
                  {#if field.format === 'pem'}
                    <input type="file" name={field.id} accept=".pem,.key" required={field.required} />
                  {:else}
                    <input type={field.kind === 'secret' ? 'password' : 'text'} name={field.id}
                      autocomplete={field.kind === 'secret' ? 'new-password' : 'off'}
                      spellcheck="false" maxlength="4096" required={field.required} />
                  {/if}
                </label>
              {/each}
            </fieldset>
          {/key}
        {/if}
        <div><button class="button button-primary" type="submit">{t(locale, 'connections.connect')}</button></div>
      </form>
    {/snippet}

    {#if data.browserAuthorization}
      <details class="disclosure" open={Boolean(form?.error && form.error !== 'connections.oauthFailed')}>
        <summary>{t(locale, 'connectionGuide.useCredentials')}</summary>
        <div class="disclosure-body">
          {@render credentials()}
        </div>
      </details>
    {:else}
      {@render credentials()}
    {/if}
    {#if provider.id === 'mistral'}
      <div class="billing-fallback">
        <p>{t(locale, 'connections.mistralCostFallback')}</p>
        <div class="inline-actions">
          <a class="button button-secondary" href="/costs/imports">{t(locale, 'invoiceImport.title')}</a>
          <a class="button button-secondary" href="https://docs.mistral.ai/admin/billing-usage" rel="noreferrer" target="_blank">
            {t(locale, 'connections.mistralBillingHelp')}
          </a>
        </div>
      </div>
    {/if}
  </section>
</div>

<style>
  .provider-nav {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 1rem;
    border-block-end: 1px solid var(--border);
  }

  .provider-nav a {
    display: flex;
    align-items: center;
    min-block-size: 44px;
    padding: 0.5rem 0.25rem;
    border-block-end: 2px solid transparent;
    color: var(--muted);
    text-decoration: none;
  }

  .provider-nav a:hover {
    color: var(--text);
    text-decoration: underline;
  }

  .provider-nav a[aria-current] {
    border-color: var(--primary);
    color: var(--text);
    font-weight: 650;
  }

  .billing-fallback {
    display: grid;
    gap: 0.65rem;
    margin-block-start: 1rem;
    padding-block-start: 1rem;
    border-block-start: 1px solid var(--border);
  }
</style>
