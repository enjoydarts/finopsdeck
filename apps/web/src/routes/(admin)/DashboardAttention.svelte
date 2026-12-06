<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatNumber, formatQuantity, t, type Locale, type PlainMessageKey } from '$lib/i18n';
  import { formatAlertValue } from '$lib/alert-values';
  import { dashboardFilterQuery, type DashboardFilters } from '$lib/dashboard-filters';
  import { collectionError, metricName, providerName } from '$lib/ui/measurements';
  import type { AttentionItem } from '$lib/server/dashboard-attention';
  import type { OverviewScopedAttention } from '$lib/server/overview-scoped-attention';

  let { attention, expanded, breakdownRequested, filters, hasLiveConnections, locale, timeZone }: {
    attention: { items: AttentionItem[]; more: boolean; unavailable: boolean } | OverviewScopedAttention;
    expanded: boolean;
    breakdownRequested: boolean;
    filters?: DashboardFilters;
    hasLiveConnections?: boolean;
    locale: Locale;
    timeZone: string;
  } = $props();

  const scopedStatuses = {
    choose_connection: 'dashboard.attentionScopeChooseConnection',
    renewals_only: 'dashboard.attentionScopeRenewals',
    no_connection: 'dashboard.attentionScopeNoConnection',
    unavailable: 'dashboard.attentionScopeUnavailable'
  } as const;
  const calendarTimeZone = 'UTC';
  let scoped = $derived('state' in attention ? attention : null);
  let unavailable = $derived('unavailable' in attention && attention.unavailable);
  let canToggle = $derived(!unavailable && (scoped?.state !== 'unavailable' || attention.items.length > 0));
  let scopedToggleHref = $derived.by(() => {
    if (!filters) return undefined;
    const query = dashboardFilterQuery(filters);
    if (!expanded) query.set('attention', 'all');
    if (breakdownRequested) query.set('breakdown', 'all');
    return '/?' + query + '#dashboard-attention';
  });
  const anomalyReportingTimeZones: Partial<Record<string, string>> = {
    moonshot: 'Asia/Shanghai',
    vercel: 'America/Los_Angeles'
  };
  const headings = {
    collection: 'alerts.connectionFailed',
    stale: 'dashboard.attentionStale',
    no_data: 'alerts.noData',
    anomaly: 'anomaly.title',
    budget: 'alerts.budgetThreshold',
    quota: 'alerts.quotaThreshold',
    balance: 'alerts.lowBalance',
    renewal: 'contracts.renewalReminder'
  } as const;
  const actions = {
    collection: 'dashboard.attentionReviewConnection',
    stale: 'dashboard.attentionReviewConnection',
    no_data: 'dashboard.attentionReviewConnection',
    anomaly: 'dashboard.attentionReviewAnomaly',
    budget: 'dashboard.attentionReviewBudget',
    quota: 'dashboard.attentionReviewQuota',
    balance: 'dashboard.attentionReviewBalance',
    renewal: 'dashboard.attentionReviewRenewal'
  } as const;
  const dates: Partial<Record<AttentionItem['category'], PlainMessageKey>> = {
    stale: 'dashboard.latest',
    no_data: 'dashboard.attentionWaitingSince',
    anomaly: 'dashboard.chartPeriod',
    budget: 'alerts.detected',
    quota: 'metric.observed',
    balance: 'alerts.detected',
    renewal: 'contracts.renewalOn'
  };
  const limits: Partial<Record<AttentionItem['category'], PlainMessageKey>> = {
    anomaly: 'anomaly.expected',
    budget: 'alertRules.budgetAmount',
    quota: 'metric.limit',
    balance: 'balanceRules.threshold'
  };
</script>

{#snippet reading(amount: NonNullable<AttentionItem['amount']>)}
  {#if !amount.currency && (amount.unit === 'bytes' || amount.unit === 'ms')}
    <span title={amount.value + ' ' + amount.unit}>{formatQuantity(locale, amount.value, amount.unit)}</span>
  {:else}
    {formatAlertValue(locale, amount.value, amount.currency, amount.unit)}
  {/if}
{/snippet}

<section class="panel" id="dashboard-attention" aria-labelledby="dashboard-attention-title" tabindex="-1"
  data-attention-state={scoped?.state ?? (unavailable ? 'unavailable' : 'ready')}>
  <header class="panel-heading">
    {#if scoped?.connection}
      <div>
        <h2 id="dashboard-attention-title">{t(locale, 'dashboard.attentionTitle')}</h2>
        <p><a href={'/connections/' + encodeURIComponent(scoped.connection.id)}>{scoped.connection.label}</a></p>
      </div>
    {:else}
      <h2 id="dashboard-attention-title">{t(locale, 'dashboard.attentionTitle')}</h2>
    {/if}
    {#if canToggle && expanded}
      <a href={scopedToggleHref ?? (breakdownRequested ? '/?breakdown=all#dashboard-attention' : '/#dashboard-attention')}
        data-sveltekit-preload-data={scoped || breakdownRequested ? 'false' : undefined}>
        {t(locale, 'dashboard.attentionFewer')}
      </a>
    {:else if canToggle && attention.more}
      <a href={scopedToggleHref ?? (breakdownRequested ? '/?attention=all&breakdown=all#dashboard-attention' : '/?attention=all#dashboard-attention')}
        data-sveltekit-preload-data={scoped || breakdownRequested ? 'false' : undefined}>
        {t(locale, 'dashboard.attentionMore')}
      </a>
    {/if}
  </header>
  {#if scoped && (scoped.state !== 'ready' || scoped.limited)}
    <div class="panel-empty scope-status" role="status">
      {#if scoped.state !== 'ready'}<p>{t(locale, scopedStatuses[scoped.state])}</p>{/if}
      {#if scoped.limited}<p>{t(locale, 'dashboard.attentionScopeLimited')}</p>{/if}
    </div>
  {/if}
  {#if unavailable}
    <p class="panel-empty">{t(locale, 'dashboard.attentionUnavailable')}</p>
  {:else if attention.items.length}
    <ul class="record-list attention-list">
      {#each attention.items as item, index (item.id)}
        {@const provider = item.providerId ? providerName(locale, item.providerId) : null}
        {@const heading = t(locale, headings[item.category])}
        {@const error = item.errorCode ? collectionError(locale, item.errorCode) : null}
        {@const dateLabel = dates[item.category]}
        {@const limitLabel = limits[item.category]}
        {@const zone = item.metricId === 'cloudflare.daily_zone_billed_usage_cost'}
        {@const aimlapiModel = item.category === 'anomaly' && item.providerId === 'aimlapi' && Boolean(item.detailLabel)}
        {@const reportingTimeZone = item.category === 'anomaly' && item.providerId
          ? anomalyReportingTimeZones[item.providerId] ?? calendarTimeZone : calendarTimeZone}
        <li data-attention-id={item.id} data-attention-category={item.category} data-attention-severity={item.severity}
          data-aimlapi-model-attention={aimlapiModel ? '' : undefined}>
          <div class="attention-evidence">
            <div class="attention-heading">
              <h3>{heading}</h3>
              <span class={['tag', item.severity === 'critical' ? 'critical' : 'tag-warning']}>
                {t(locale, item.severity === 'critical' ? 'alerts.critical' : 'alerts.warning')}
              </span>
            </div>
            <p class="attention-subject" id={'attention-subject-' + index}>
              {item.label}{#if provider && provider !== item.label} · {provider}{/if}
            </p>
            {#if item.detailLabel || (item.providerId && item.metricId)}
              <p class="table-secondary" id={'attention-detail-' + index}>
                {#if zone}
                  {t(locale, 'costChanges.cloudflareZone')}
                {:else if item.providerId && item.metricId}
                  {metricName(locale, { providerId: item.providerId, metricId: item.metricId })}
                {/if}
                {#if item.detailLabel}
                  {#if item.providerId && item.metricId} · {/if}{item.detailLabel}
                {/if}
              </p>
            {/if}
            {#if error && error !== heading}
              <p class="table-secondary">{error}</p>
            {:else if item.category === 'stale'}
              <p class="table-secondary">{t(locale, 'dashboard.attentionStaleExplanation')}</p>
            {/if}
            {#if item.amount || item.limit || item.utilization != null}
              <p class="table-secondary">
                {#if item.amount}
                  {@render reading(item.amount)}
                {/if}
                {#if item.limit}
                  {#if item.amount} · {/if}
                  {#if limitLabel}{t(locale, limitLabel)} {/if}
                  {@render reading(item.limit)}
                {/if}
                {#if item.utilization != null}
                  {#if item.amount || item.limit} · {/if}
                  <span title={item.utilization + '%'}>{formatNumber(locale, item.utilization, {
                    style: 'unit', unit: 'percent', unitDisplay: 'narrow', maximumSignificantDigits: 4, roundingMode: 'trunc'
                  })}</span>
                {/if}
              </p>
            {/if}
            {#if item.at}
              <p class="table-secondary">
                {#if dateLabel}{t(locale, dateLabel)} · {/if}
                {#if item.atKind === 'date'}
                  <time datetime={item.at}>{formatCalendarDate(locale, item.at)}</time> · {reportingTimeZone}
                {:else}
                  <time datetime={item.at}>{formatDateTime(locale, timeZone, item.at)}</time>
                {/if}
              </p>
            {/if}
          </div>
          <div class="flex flex-wrap items-center gap-2">
            {#snippet incidentLink(href: string)}
              <a class="button button-secondary button-compact" {href}
                id={'attention-incident-' + index} aria-labelledby={'attention-incident-' + index + ' attention-subject-' + index}
                aria-describedby={aimlapiModel ? 'attention-detail-' + index : undefined}>
                {t(locale, 'anomaly.viewIncident')}
              </a>
            {/snippet}
            {#if aimlapiModel && item.incidentHref}
              {@render incidentLink(item.incidentHref)}
            {/if}
            {#if !aimlapiModel || item.href !== item.incidentHref}
              <a class="button button-secondary button-compact" href={item.href}
                data-sveltekit-preload-data={item.category === 'anomaly' &&
                  (item.providerId === 'aimlapi' || item.providerId === 'openrouter' || item.providerId === 'moonshot' || item.providerId === 'github' ||
                    item.providerId === 'vercel') ? 'false' : undefined}
                id={'attention-action-' + index} aria-labelledby={'attention-action-' + index + ' attention-subject-' + index}
                aria-describedby={(zone || aimlapiModel) && item.detailLabel ? 'attention-detail-' + index : undefined}>
                {t(locale, actions[item.category])}
              </a>
            {/if}
            {#if !aimlapiModel && item.incidentHref}
              {@render incidentLink(item.incidentHref)}
            {/if}
          </div>
        </li>
      {/each}
    </ul>
    {#if expanded && attention.more}
      <p class="panel-note">{t(locale, 'dashboard.attentionLimit', { count: formatNumber(locale, attention.items.length) })}</p>
    {/if}
  {:else if scoped}
    {#if scoped.state !== 'unavailable'}
      <p class="panel-empty">{t(locale, 'dashboard.attentionScopeEmpty')}</p>
    {/if}
  {:else}
    <p class="panel-empty">{t(locale, hasLiveConnections ? 'dashboard.attentionEmpty' : 'connections.empty')}</p>
  {/if}
</section>

<style>
  #dashboard-attention { scroll-margin-block-start: 72px; }
  .scope-status { padding-block: 0.75rem; }
  .scope-status + .panel-empty { padding-block-start: 0; }
  .attention-evidence { min-inline-size: 0; overflow-wrap: anywhere; }
  .attention-heading { display: flex; align-items: center; flex-wrap: wrap; gap: 0.25rem 0.5rem; }
  .attention-heading h3 { font-size: 0.9rem; }
  .attention-subject { margin-block-start: 0.25rem; font-size: 0.85rem; font-weight: 600; }
  .attention-list a { max-inline-size: 100%; white-space: normal; overflow-wrap: anywhere; }
  .critical { color: var(--danger); background: var(--danger-soft); }
</style>
