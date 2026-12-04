<script lang="ts">
  import { page } from '$app/state';
  import { formatDateTime, formatNumber, t } from '$lib/i18n';
  import ConnectionStatus from '$lib/ui/ConnectionStatus.svelte';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import ProviderLogo from '$lib/ui/ProviderLogo.svelte';
  import { collectionError, providerName } from '$lib/ui/measurements';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  let locale = $derived(data.locale);
  let timeZone = $derived(data.settings.timeZone);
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
{#if form?.manageBird}
  <a href="https://bird.com/dashboard/profile/connected-apps" rel="noreferrer">{t(locale, 'connections.birdManageGrant')}</a>
{/if}
{#if form?.manageGitHub}
  <a href={form.manageGitHub} rel="noreferrer">{t(locale, 'connections.githubManageGrant')}</a>
{/if}

<div class="split-grid">
  <section class="panel connection-list" aria-label={t(locale, 'connections.title')}>
    {#if data.connections.length}
      <ul class="connection-records">
        {#each data.connections as connection (connection.id)}
          <li class:synthetic-record={connection.providerId === 'fixture'}>
            <div class="connection-top">
              <div class="provider-identity">
                <ProviderLogo providerId={connection.providerId} size="small" />
                <div>
                  <a class="record-name" href={'/connections/' + encodeURIComponent(connection.id)}>{connection.label}</a>
                  <p class="table-secondary">{providerName(locale, connection.providerId)}</p>
                  <p class="table-secondary">{t(locale,'connections.reference')} · <code>{connection.id.slice(0,8)}</code>
                    {#if data.resourceCounts[connection.id]} · {t(locale,'connections.resourceCount',{
                      count:formatNumber(locale,data.resourceCounts[connection.id])
                    })}{/if}
                  </p>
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
              {#if data.canAuthorizeProvider && data.oauthActions[connection.id]}
                <form method="POST" action={data.oauthActions[connection.id]}>
                  <input type="hidden" name="connectionId" value={connection.id} />
                  <input type="hidden" name="label" value={connection.label} />
                  {#if connection.providerId === 'github'}
                    <label class="field">
                      <span>{t(locale, 'connections.githubRenamedOrganization')}</span>
                      <input name="organization" maxlength="39" autocomplete="off" autocapitalize="none" spellcheck="false" />
                    </label>
                  {/if}
                  <button class="button button-secondary button-compact" type="submit">
                    {t(locale, 'connections.reauthorizeProvider', { provider: providerName(locale, connection.providerId) })}
                  </button>
                </form>
              {:else if data.canAuthorizeProvider && data.oauthNewConnections[connection.id] && connection.lastError === 'unauthorized'}
                <a class="button button-secondary button-compact" href={data.oauthNewConnections[connection.id]}>
                  {t(locale, 'connections.authorizeProvider', { provider: providerName(locale, connection.providerId) })}
                </a>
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
              {:else if !(connection.lastError === 'unauthorized' && (data.oauthActions[connection.id] || data.oauthNewConnections[connection.id]))}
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
    <form action="/connections" method="GET" class="provider-picker">
      <label class="field">
        <span>{t(locale, 'common.provider')}</span>
        <select name="provider" required>
          {#each data.providers as provider (provider.id)}
            <option value={provider.id}>{providerName(locale, provider.id)}</option>
          {/each}
        </select>
      </label>
      <button class="button button-secondary" type="submit">{t(locale, 'connections.chooseProvider')}</button>
    </form>
  </section>
</div>
