<script lang="ts">
  import { page } from '$app/state';
  import { formatDateTime, t } from '$lib/i18n';
  import { providerText } from '$lib/providers';
  import ConnectionStatus from '$lib/ui/ConnectionStatus.svelte';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import ProviderLogo from '$lib/ui/ProviderLogo.svelte';
  import { collectionError, providerName } from '$lib/ui/measurements';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  let locale = $derived(data.locale);
  let timeZone = $derived(data.settings.timeZone);
  let requestedProvider = $derived(page.url.searchParams.get('provider'));
  let selectedProvider = $derived(data.providers.find((provider) => provider.id === requestedProvider) ?? data.providers[0]);
</script>

<svelte:head>
  <title>{t(locale, 'connections.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale, 'connections.title')}</h1>
    <p class="page-description">{t(locale, 'connections.description')}</p>
  </div>
  <a href="#add-connection" class="button button-primary">{t(locale, 'connections.add')}</a>
</header>

<FormFeedback {locale} feedback={form} />
{#if page.url.searchParams.get('oauth') === 'canceled'}
  <p role="status">{t(locale, 'connections.oauthCanceled')}</p>
{:else if page.url.searchParams.get('oauth') === 'failed'}
  <p role="alert">{t(locale, 'connections.oauthFailed')}</p>
{/if}
{#if form?.manageGrant}
  <a href="https://cloud.digitalocean.com/account/api" rel="noreferrer">{t(locale, 'connections.oauthManage')}</a>
{/if}

<div class="split-grid">
  <section class="panel connection-list" aria-label={t(locale, 'connections.title')}>
    {#if data.connections.length}
      <ul class="connection-records">
        {#each data.connections as connection (connection.id)}
          <li>
            <div class="connection-top">
              <div class="provider-identity">
                <ProviderLogo providerId={connection.providerId} size="small" />
                <div>
                  <a class="record-name" href={'/connections/' + encodeURIComponent(connection.id)}>{connection.label}</a>
                  <p class="table-secondary">{providerName(locale, connection.providerId)}</p>
                </div>
              </div>
              <div class="tag-group flex flex-wrap items-start gap-1.5">
                <ConnectionStatus {locale} providerId={connection.providerId} status={connection.status} />
              </div>
            </div>
            <dl class="connection-facts">
              <div>
                <dt>{t(locale, 'connections.lastObservation')}</dt>
                <dd>
                  {#if connection.lastCollectedAt}
                    <time datetime={connection.lastCollectedAt}>
                      {formatDateTime(locale, timeZone, connection.lastCollectedAt)}
                    </time>
                  {:else}
                    {t(locale, 'connections.noneCollected')}
                  {/if}
                </dd>
              </div>
              {#if connection.lastError}
                <div>
                  <dt>{t(locale, 'connections.lastError')}</dt>
                  <dd>{collectionError(locale, connection.lastError)}</dd>
                </div>
              {/if}
            </dl>
            <div class="inline-actions">
              {#if data.oauthIds.includes(connection.id)}
                <form method="POST" action="?/oauth">
                  <input type="hidden" name="connectionId" value={connection.id} />
                  <input type="hidden" name="label" value={connection.label} />
                  <button class="button button-secondary button-compact" type="submit">{t(locale, 'connections.oauthReconnect')}</button>
                </form>
              {/if}
              {#if connection.status !== 'paused'}
                <form method="POST" action="?/collect">
                  <input type="hidden" name="connectionId" value={connection.id} />
                  <button type="submit" class="button button-secondary button-compact">
                    {t(locale, 'connections.collect')}
                  </button>
                </form>
                <form method="POST" action="?/pause">
                  <input type="hidden" name="connectionId" value={connection.id} />
                  <button type="submit" class="button button-secondary button-compact">
                    {t(locale, 'connections.pause')}
                  </button>
                </form>
              {:else if !(data.oauthIds.includes(connection.id) && connection.lastError === 'unauthorized')}
                <form method="POST" action="?/resume">
                  <input type="hidden" name="connectionId" value={connection.id} />
                  <button type="submit" class="button button-secondary button-compact">
                    {t(locale, 'connections.resume')}
                  </button>
                </form>
              {/if}
              <details class="disclosure">
                <summary>{t(locale, 'connections.disconnect')}</summary>
                <form method="POST" action="?/disconnect" class="disclosure-body">
                  <input type="hidden" name="connectionId" value={connection.id} />
                  <p>{t(locale, 'connections.disconnectConfirm')}</p>
                  <button type="submit" class="button button-danger button-compact">
                    {t(locale, 'connections.disconnect')}
                  </button>
                </form>
              </details>
            </div>
          </li>
        {/each}
      </ul>
    {:else}
      <p class="panel-empty">{t(locale, 'connections.empty')}</p>
    {/if}
  </section>

  <section id="add-connection" class="panel form-panel" aria-labelledby="add-connection-title">
    <h2 id="add-connection-title">{t(locale, 'connections.add')}</h2>
    <form action="/connections#add-connection" method="GET" class="provider-picker">
      <label class="field">
        <span>{t(locale, 'common.provider')}</span>
        <select name="provider" value={selectedProvider?.id} required>
          {#each data.providers as provider (provider.id)}
            <option value={provider.id}>{providerName(locale, provider.id)}</option>
          {/each}
        </select>
      </label>
      <button class="button button-secondary" type="submit">{t(locale, 'connections.chooseProvider')}</button>
    </form>

    {#if selectedProvider}
      {@const provider = selectedProvider}
      <div class="provider-instructions">
        <div class="provider-identity">
          <ProviderLogo providerId={provider.id} />
          <div>
            <p class="record-name">{providerName(locale, provider.id)}</p>
            <span class={['tag', provider.synthetic ? 'tag-synthetic' : 'tag-neutral']}>
              {t(locale, provider.synthetic ? 'connections.synthetic' : 'connections.fixtureTested')}
            </span>
          </div>
        </div>
        {#if provider.synthetic}
          <p>{t(locale, 'connections.syntheticDescription')}</p>
        {/if}
        <p>{providerText(locale, provider.id, 'description')}</p>
        {#if provider.id === 'digitalocean'}
          <form method="POST" action="?/oauth" class="stack-form">
            <p>{t(locale, 'connections.oauthPermissions')}</p>
            <label class="field">
              <span>{t(locale, 'connections.label')}</span>
              <input name="label" type="text" maxlength="80" value={providerName(locale, provider.id)} required />
            </label>
            <div><button type="submit" class="button button-primary">{t(locale, 'connections.oauthConnect')}</button></div>
          </form>
        {/if}
        <h3>{t(locale, 'connections.permissions')}</h3>
        <p>{provider.fields.length
          ? providerText(locale, provider.id, 'permissions')
          : t(locale, 'connections.noPermissions')}</p>
        {#if provider.docsUrl}
          <a href={provider.docsUrl} rel="noreferrer">{t(locale, 'common.docs')}</a>
        {/if}
      </div>

      <form method="POST" action={'?/connect&provider=' + encodeURIComponent(provider.id)} class="stack-form">
        <input type="hidden" name="providerId" value={provider.id} />
        <label class="field">
          <span>{t(locale, 'connections.label')}</span>
          <input name="label" type="text" maxlength="80" value={providerName(locale, provider.id)} required />
        </label>
        {#if provider.fields.length}
          <fieldset class="credential-fields">
            <legend>{t(locale, 'connections.credentials')}</legend>
            {#each provider.fields as field (field.id)}
              <label class="field">
                <span>{providerText(locale, provider.id, field.labelKey)}</span>
                <input type={field.kind === 'secret' ? 'password' : 'text'} name={field.id}
                  autocomplete={field.kind === 'secret' ? 'new-password' : 'off'}
                  spellcheck="false" maxlength="4096" required={field.required} />
              </label>
            {/each}
          </fieldset>
        {/if}
        <div><button class="button button-primary" type="submit">{t(locale, 'connections.connect')}</button></div>
      </form>
    {/if}
  </section>
</div>
