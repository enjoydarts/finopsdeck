<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatNumber, t, type Locale } from '$lib/i18n';
  import { providerText, type Manifest } from '$lib/providers';
  import type { ProviderConnectionPreview } from '$lib/server/provider-connection-preview';
  import ConnectionStatus from './ConnectionStatus.svelte';
  import { authKeys, collectionError, verificationLevelKeys } from './measurements';

  let { preview, provider, locale, timeZone, browserAuthorization, permissions }: {
    preview: ProviderConnectionPreview;
    provider: {id:string;connections:readonly Pick<Manifest['connections'][number],'id'|'kind'|'docsUrl'>[]};
    locale: Locale;
    timeZone: string;
    browserAuthorization: boolean;
    permissions?: string;
  } = $props();

  const capabilityNames = {
    billing: 'providerDashboard.billing', usage: 'providers.capabilityUsage', quotas: 'providers.capabilityQuota',
    resources: 'providerDashboard.resources', balance: 'providers.capabilityBalance', historicalUsage: 'history.title',
    pricing: 'connectionPreview.pricing', nativeFocus: 'connectionPreview.nativeFocus'
  } as const;
  const states = {
    supported: 'connectionPreview.implemented', unsupported: 'providerDashboard.unsupported', unknown: 'common.unknown',
    permission_required: 'providerDashboard.permission', plan_required: 'providerDashboard.plan'
  } as const;
  const grains = {
    hourly: 'connectionPreview.hourly', daily: 'scheduledReports.daily', monthly: 'scheduledReports.monthly',
    instant: 'connectionPreview.instant', unknown: 'common.unknown'
  } as const;
  const scopes = {
    account: 'metric.account', resource: 'metric.resource', project: 'metric.project', unknown: 'common.unknown'
  } as const;
</script>

<section class="panel form-panel preview" aria-labelledby="connection-preview-heading">
  <header>
    <h2 id="connection-preview-heading">{t(locale, 'connectionPreview.title')}</h2>
    <p class="table-secondary">{t(locale, 'connectionPreview.declared')}</p>
  </header>
  <dl class="data-facts capability-facts">
    {#each preview.capabilities as row (row.id)}
      <div data-provider-capability={row.id} data-capability-state={row.state} data-verification-level={row.level}>
        <dt>{t(locale, capabilityNames[row.id])}</dt>
        <dd>
          {t(locale, states[row.state])}
          {#if row.level}
            <span class="tag tag-neutral">{t(locale, verificationLevelKeys[row.level])}</span>
          {/if}
          {#if row.checkedOn}
            <span class="table-secondary">{t(locale, 'connectionPreview.checkedOn')}
              <time datetime={row.checkedOn}>{formatCalendarDate(locale, row.checkedOn)}</time>
            </span>
          {/if}
        </dd>
      </div>
    {/each}
  </dl>

  <details class="disclosure">
    <summary>{t(locale, 'connectionGuide.collectedData')} ({formatNumber(locale, preview.metrics.length)})</summary>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-label={t(locale, 'connectionGuide.collectedData')} tabindex="0">
      <table>
        <thead><tr>
          <th scope="col">{t(locale, 'metric.metric')}</th>
          <th scope="col">{t(locale, 'connectionPreview.grain')}</th>
          <th scope="col">{t(locale, 'metric.coverage')}</th>
        </tr></thead>
        <tbody>
          {#each preview.metrics as metric (metric.key)}
            <tr>
              <th scope="row">
                {#if metric.sourceDocsUrl}
                  <a href={metric.sourceDocsUrl} target="_blank" rel="noreferrer">{providerText(locale, provider.id, metric.labelKey)}</a>
                {:else}
                  {providerText(locale, provider.id, metric.labelKey)}
                {/if}
              </th>
              <td>{t(locale, grains[metric.grain])}</td>
              <td>{t(locale, scopes[metric.scope])}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </details>

  <section class="preview-section" aria-labelledby="plan-access-heading">
    <h3 id="plan-access-heading">{t(locale, 'connectionPreview.planAndAccess')}</h3>
    {#if preview.access.length}
      <ul class="space-y-3">
        {#each preview.access as row (row.descriptionKey)}
          <li data-provider-access={row.capabilities.join(' ')}>
            <strong>{row.capabilities.map(id => t(locale, capabilityNames[id])).join(' · ')}</strong>
            <p>{t(locale, row.descriptionKey)}</p>
            <p class="table-secondary">
              <a href={row.docsUrl} target="_blank" rel="noreferrer">{t(locale, 'common.docs')}</a>
              · {t(locale, 'connectionPreview.checkedOn')}
              <time datetime={row.reviewedOn}>{formatCalendarDate(locale, row.reviewedOn)}</time>
            </p>
          </li>
        {/each}
      </ul>
    {:else}
      <p>{t(locale, 'connectionPreview.planUnconfirmed')}</p>
      {#if preview.docsUrl}<a href={preview.docsUrl} target="_blank" rel="noreferrer">{t(locale, 'common.docs')}</a>{/if}
    {/if}
  </section>

  <section class="preview-section" aria-labelledby="permissions-heading">
    <h3 id="permissions-heading">{t(locale, 'connectionPreview.permissions')}</h3>
    {#if browserAuthorization}
      <p><a href="#connect-provider-heading">{t(locale, 'providers.browserAuthorization')}</a></p>
      <h4 id="credential-permissions-heading">{t(locale, 'connectionGuide.useCredentials')}</h4>
    {/if}
    <p>{permissions ?? providerText(locale, provider.id, 'permissions')}</p>
    <ul class="list-disc space-y-1 pl-5">
      {#each provider.connections as method (method.id)}
        <li>
          <a href={method.docsUrl} target="_blank" rel="noreferrer">{t(locale, authKeys[method.kind])}</a>
        </li>
      {/each}
    </ul>
  </section>

  <section class="preview-section" aria-labelledby="recent-connections-heading">
    <h3 id="recent-connections-heading">{t(locale, 'connectionPreview.recent')}</h3>
    {#if preview.recentConnections.length}
      <ul class="connection-records">
        {#each preview.recentConnections as item (item.id)}
          <li data-existing-connection={item.id}>
            <div class="connection-top flex-wrap">
              <a class="record-name" href={'/connections/' + encodeURIComponent(item.id)}>{item.label}</a>
              <ConnectionStatus {locale} providerId={item.providerId} status={item.status} />
            </div>
            <dl class="connection-facts">
              <div>
                <dt>{t(locale, 'connections.lastObservation')}</dt>
                <dd>
                  {#if item.lastCollectedAt}
                    <time datetime={item.lastCollectedAt}>{formatDateTime(locale, timeZone, item.lastCollectedAt)}</time>
                  {:else}
                    {t(locale, 'connections.noneCollected')}
                  {/if}
                </dd>
              </div>
              {#if item.lastError}
                <div data-collection-error>
                  <dt>{t(locale, 'connections.lastError')}</dt>
                  <dd>{collectionError(locale, item.lastError)}</dd>
                </div>
              {/if}
            </dl>
          </li>
        {/each}
      </ul>
    {:else}
      <p>{t(locale, 'connectionPreview.noSavedConnections')}</p>
    {/if}
  </section>
</section>

<style>
  .preview, .preview-section { display: grid; gap: 0.65rem; min-inline-size: 0; overflow-wrap: anywhere; }
  .preview-section { border-block-start: 1px solid var(--border); padding-block-start: 0.85rem; }
  .capability-facts { margin: 0; }
</style>
