<script lang="ts">
  import { exactNumberFormatter, formatDateTime, formatNumber, formatQuantity, t, type Locale } from '$lib/i18n';
  import { formatAlertValue } from '$lib/alert-values';
  import { measurementKey, metricName, metricUnit, providerName, type Measurement } from '$lib/ui/measurements';
  import { isStaleObservation } from '$lib/ui/observation-freshness';
  import type { DashboardResourceOutlook } from '$lib/server/dashboard-resource-outlook';
  import type { DashboardResourceScope } from '$lib/server/overview-scoped-resource-outlook';

  let { locale, timeZone, resourceOutlook, scope }: {
    locale: Locale;
    timeZone: string;
    resourceOutlook: DashboardResourceOutlook;
    scope?: DashboardResourceScope;
  } = $props();

  let balances = $derived(resourceOutlook.balances);
  let allowances = $derived(resourceOutlook.allowances);
  let freeQuotas = $derived(resourceOutlook.freeQuotas);
  let observedBalances = $derived(scope?.observedBalances);
  let hasBalanceForecast = $derived(Boolean(balances?.rows.length || balances?.truncated));
  let showBalance = $derived(!scope || scope.kinds?.balance &&
    (hasBalanceForecast || Boolean(observedBalances?.rows.length || observedBalances?.more)));
  let showAllowance = $derived(!scope || scope.kinds?.allowance && Boolean(allowances?.rows.length || allowances?.truncated));
  let showQuota = $derived(!scope || scope.kinds?.quotas && Boolean(freeQuotas.rows.length || freeQuotas.more));
  let displayedSections = $derived(Number(Boolean(showBalance)) + Number(Boolean(showAllowance)) + Number(Boolean(showQuota)));
  let readFailed = $derived(scope?.kinds?.balance && (!balances || observedBalances === null) ||
    scope?.kinds?.allowance && !allowances || scope?.kinds?.quotas && freeQuotas.unavailable);
  let asOf = $derived(scope?.asOf ? Date.parse(scope.asOf) : Date.now());

  const scopeMessages = {
    choose_connection: 'costChanges.chooseConnection',
    no_connection: 'connections.empty',
    unsupported_scope: 'overviewResource.unsupportedScope',
    unsupported_period: 'overviewResource.unsupportedPeriod',
    paused: 'connections.paused',
    unavailable: 'dashboard.resourceUnavailable'
  } as const;
  const balanceDescriptions = [
    ['aimlapi', 'forecast.aimlapiBalanceDescription'],
    ['matmul_cloud', 'forecast.balanceDescription'],
    ['moonshot', 'forecast.moonshotBalanceDescription'],
    ['openrouter', 'forecast.openrouterBalanceDescription']
  ] as const;
  let descriptions = $derived(balanceDescriptions.filter(([providerId]) =>
    balances?.rows.some(row => row.providerId === providerId && row.exhaustionAt)));
  const balanceReasons = {
    projected: 'metric.unavailable',
    connection_unavailable: 'dashboard.balanceConnectionUnavailable',
    missing_balance: 'dashboard.noBalances',
    stale_balance: 'dashboard.stale',
    freeze_unknown: 'dashboard.balanceFreezeUnknown',
    frozen: 'forecast.balanceFrozen',
    nonpositive_balance: 'forecast.balanceDepleted',
    incomplete_history: 'forecast.incomplete',
    inconsistent_credits: 'forecast.inconsistentCredits',
    no_drain: 'forecast.noRecentUsage',
    beyond_horizon: 'forecast.beyondHorizon'
  } as const;
  const allowanceReasons = {
    projected: 'metric.unavailable',
    at_limit: 'forecast.atLimit',
    below_limit: 'forecast.belowLimit',
    no_usage: 'forecast.noRecentUsage',
    stale: 'forecast.noProjectedDate',
    insufficient_history: 'dashboard.allowanceHistory'
  } as const;

  function observedAmount(row: Measurement) {
    if (row.quality === 'unavailable' || !row.currency && row.unit === 'money') return null;
    if (row.currency) return formatAlertValue(locale, row.value, row.currency, row.unit);
    const unit = metricUnit(locale, row);
    const amount = exactNumberFormatter(locale)(row.value);
    return unit ? amount + ' ' + unit : amount;
  }

  function quantity(value: string | null, unit: string, currency: string | null, scaleDuration: boolean) {
    if (value === null) return t(locale, 'common.unavailable');
    if (currency) return formatAlertValue(locale, value, currency, unit);
    if (unit === 'bytes' || (unit === 'ms' && scaleDuration)) return formatQuantity(locale, value, unit);
    const fractionDigits = value.split('.')[1]?.length ?? 0;
    const amount = fractionDigits > 100 ? value : formatNumber(locale, value, { maximumFractionDigits: fractionDigits });
    return amount + ' ' + metricUnit(locale, { unit, currency });
  }

  function exactQuantity(value: string | null, unit: string, currency: string | null, scaleDuration: boolean) {
    return value !== null && !currency && (unit === 'bytes' || (unit === 'ms' && scaleDuration))
      ? value + ' ' + metricUnit(locale, { unit, currency }) : undefined;
  }
</script>

{#snippet rowScope(providerId: string, connectionId: string, connectionLabel: string, scopeId: string, scopeLabel?: string | null)}
  <p class="table-secondary">
    {providerName(locale, providerId)} · <a href={'/connections/' + encodeURIComponent(connectionId)}>{connectionLabel}</a> ·
    {scopeLabel ?? (scopeId === 'account' ? t(locale, 'metric.account') : scopeId)}
  </p>
{/snippet}

{#snippet instant(value: string)}
  <time datetime={value}>{formatDateTime(locale, timeZone, value)}</time>
{/snippet}

{#snippet allowanceValues(used: string | null, limit: string | null, percent: string | null, unit: string, currency: string | null,
  progressLabel: string | undefined, scaleDuration = true)}
  <dl class="resource-values">
    <div>
      <dt>{t(locale, 'providers.capabilityUsage')}</dt>
      <dd title={exactQuantity(used, unit, currency, scaleDuration)}>{quantity(used, unit, currency, scaleDuration)}</dd>
    </div>
    <div>
      <dt>{t(locale, 'metric.limit')}</dt>
      <dd title={exactQuantity(limit, unit, currency, scaleDuration)}>{quantity(limit, unit, currency, scaleDuration)}</dd>
    </div>
    {#if percent !== null}
      <div>
        <dt>{t(locale, 'usage.utilization')}</dt>
        <dd title={percent + '%'}>
          {formatNumber(locale, percent, { maximumSignificantDigits: 4, roundingMode: 'trunc' })}%
          {#if progressLabel}
            <progress class={{ 'over-limit': Number(percent) >= 100 }} max="100" value={Math.min(100, Number(percent))}
              aria-label={progressLabel + ' · ' + t(locale, 'usage.utilization')}></progress>
          {/if}
        </dd>
      </div>
    {/if}
  </dl>
{/snippet}

{#snippet balanceSection()}
  <section data-resource-kind="balance" data-resource-report={balances ? balances.truncated ? 'truncated' : 'ready' : 'unavailable'}
    aria-labelledby="dashboard-wallet-title">
    <header class="resource-heading">
      <h3 id="dashboard-wallet-title">{t(locale, scope && !hasBalanceForecast ? 'dashboard.balanceChart' : 'forecast.balanceTitle')}</h3>
      {#if scope && !hasBalanceForecast}
        <a href="/usage">{t(locale, 'nav.usage')}</a>
      {:else}
        <a href={hasBalanceForecast ? '/costs#balance-forecast-title' : '/costs'}>{t(locale, 'nav.costs')}</a>
      {/if}
    </header>
    {#if !scope && !balances}
      <p class="resource-note">{t(locale, 'dashboard.resourceUnavailable')}</p>
    {:else if balances?.rows.length}
      <ul class="resource-list">
        {#each balances.rows as row (JSON.stringify([row.connectionId, row.resourceId, row.metricId, row.currency]))}
          <li data-resource-state={row.reason} data-resource-connection={row.connectionId}>
            <h4>{metricName(locale, row)}</h4>
            {@render rowScope(row.providerId, row.connectionId, row.connectionLabel, row.resourceId)}
            <dl class="resource-values">
              <div>
                <dt>{t(locale, 'balanceRules.observed')}</dt>
                <dd>{row.balance ? formatAlertValue(locale, row.balance.amount, row.balance.currency, 'money') : t(locale, 'common.unavailable')}</dd>
              </div>
              <div>
                <dt>{t(locale, 'forecast.exhaustionAt')}</dt>
                <dd>
                  {#if row.exhaustionAt}
                    <time datetime={row.exhaustionAt} data-resource-projection>{formatDateTime(locale, timeZone, row.exhaustionAt)}</time>
                  {:else}
                    {t(locale, balanceReasons[row.reason])}
                  {/if}
                </dd>
              </div>
            </dl>
            {#if typeof row.autoTopUpEnabled === 'boolean'}
              <p class="table-secondary">
                {t(locale, row.autoTopUpEnabled ? 'forecast.aimlapiAutoTopUpEnabled' : 'forecast.aimlapiAutoTopUpDisabled')}
              </p>
            {/if}
            {#if row.observedAt}
              <p class="table-secondary">{t(locale, 'metric.observed')} · {@render instant(row.observedAt)}</p>
            {/if}
          </li>
        {/each}
      </ul>
      {#each descriptions as [providerId, message] (providerId)}
        <p class="resource-note">
          {#if descriptions.length > 1}{providerName(locale, providerId)} · {/if}{t(locale, message)}
        </p>
      {/each}
      {#if balances.more || balances.truncated}<p class="resource-note">{t(locale, 'dashboard.moreInReport')}</p>{/if}
    {:else if balances?.truncated}
      <p class="resource-note">{t(locale, 'forecast.tooManyResourceSeries')}</p>
    {:else if !scope}
      <p class="resource-note">{t(locale, 'dashboard.balanceOutlookEmpty')}</p>
    {/if}
    {#if observedBalances?.rows.length}
      <ul class="resource-list">
        {#each observedBalances.rows as row (measurementKey(row))}
          {@const amount = observedAmount(row)}
          {@const stale = isStaleObservation(row.observedAt, asOf)}
          <li data-resource-observed-balance data-resource-state={amount === null ? 'unavailable' : stale ? 'stale' : 'ready'}
            data-resource-connection={row.connectionId} data-resource-balance-currency={row.currency}>
            <h4>{metricName(locale, row)}</h4>
            {@render rowScope(row.providerId, row.connectionId, row.connectionLabel, row.resourceId, row.resourceName)}
            <dl class="resource-values">
              <div>
                <dt>{t(locale, 'balanceRules.observed')}</dt>
                <dd data-resource-balance-amount={amount === null ? undefined : row.value}>
                  {amount ?? t(locale, 'common.unavailable')}
                </dd>
              </div>
            </dl>
            <p class="table-secondary">{t(locale, 'metric.observed')} · {@render instant(row.observedAt)}</p>
            {#if amount !== null && stale}
              <p class="table-secondary">{t(locale, 'dashboard.staleDescription')}</p>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
    {#if observedBalances?.more}
      <p class="resource-note">
        {t(locale, 'dashboard.moreInReport')}
        {#if hasBalanceForecast} · <a href="/usage">{t(locale, 'nav.usage')}</a>{/if}
      </p>
    {/if}
  </section>
{/snippet}

{#snippet allowanceSection()}
  <section data-resource-kind="allowance" data-resource-report={allowances ? allowances.truncated ? 'truncated' : 'ready' : 'unavailable'}
    aria-labelledby="dashboard-allowance-title">
    <header class="resource-heading">
      <h3 id="dashboard-allowance-title">{t(locale, 'forecast.allowanceTitle')}</h3>
      <a href={allowances?.rows.length || allowances?.truncated ? '/usage#allowance-forecast-title' : '/usage'}>{t(locale, 'nav.usage')}</a>
    </header>
    {#if !allowances}
      <p class="resource-note">{t(locale, 'dashboard.resourceUnavailable')}</p>
    {:else if allowances.rows.length}
      <ul class="resource-list">
        {#each allowances.rows as row (JSON.stringify([row.connectionId, row.providerId, row.scopeId, row.metricId]))}
          {@const metric = metricName(locale, row)}
          {@const progressLabel = row.scopeId === 'account' ? metric : metric + ' · ' + (row.scopeLabel ?? row.scopeId)}
          <li data-resource-state={row.reason} data-resource-connection={row.connectionId}>
            <h4>{metric}</h4>
            {@render rowScope(row.providerId, row.connectionId, row.connectionLabel, row.scopeId, row.scopeLabel)}
            <p class="table-secondary">{t(locale, 'providerDashboard.quotaIncluded')}</p>
            {#if row.reason === 'stale'}
              <p class="table-secondary">{t(locale, 'dashboard.allowanceStaleReading')}</p>
            {/if}
            {@render allowanceValues(row.used, row.limit, row.utilizationPercent, row.unit, null,
              row.reason === 'stale' ? undefined : progressLabel, false)}
            <dl class="resource-values">
              <div>
                <dt>{t(locale, 'forecast.limitAt')}</dt>
                <dd>
                  {#if row.projectedLimitAt}
                    <time datetime={row.projectedLimitAt} data-resource-projection>{formatDateTime(locale, timeZone, row.projectedLimitAt)}</time>
                  {:else}
                    {t(locale, allowanceReasons[row.reason])}
                  {/if}
                </dd>
              </div>
              {#if row.projectedOverageCost}
                <div>
                  <dt><a href={row.projectedOverageCost.priceSource}>{t(locale, 'forecast.cycleOverage')}</a></dt>
                  <dd>{formatAlertValue(locale, row.projectedOverageCost.amount, row.projectedOverageCost.currency, 'money')}</dd>
                </div>
              {/if}
            </dl>
            <p class="table-secondary">{t(locale, 'metric.resetAt')} · {@render instant(row.resetAt)}</p>
            {#if row.providerId === 'cloudflare' && row.usageThrough}
              <p class="table-secondary">{t(locale, 'forecast.usageThrough')} · {@render instant(row.usageThrough)}</p>
            {/if}
            <p class="table-secondary">{t(locale, 'metric.observed')} · {@render instant(row.observedAt)}</p>
          </li>
        {/each}
      </ul>
      {#if allowances.more || allowances.truncated}<p class="resource-note">{t(locale, 'dashboard.moreInReport')}</p>{/if}
    {:else if allowances.truncated}
      <p class="resource-note">{t(locale, 'forecast.tooManyResourceSeries')}</p>
    {:else}
      <p class="resource-note">{t(locale, 'dashboard.allowanceOutlookEmpty')}</p>
    {/if}
  </section>
{/snippet}

{#snippet quotaSection()}
  <section data-resource-kind="quota" aria-labelledby="dashboard-free-quotas-title">
    <header class="resource-heading">
      <h3 id="dashboard-free-quotas-title">{t(locale, 'dashboard.otherFreeQuotas')}</h3>
      <a href="/usage#quotas">{t(locale, 'providers.capabilityQuota')}</a>
    </header>
    {#if freeQuotas.rows.length}
      <ul class="resource-list">
        {#each freeQuotas.rows as row (JSON.stringify([row.connectionId, row.providerId, row.metricKey, row.scope, row.scopeId,
          row.kind, row.unit, row.currency, row.windowType, row.windowCadence, row.windowId, row.windowStart, row.windowEnd,
          row.resetAt, row.timezone, row.sourceRef]))}
          {@const metric = metricName(locale, { providerId: row.providerId, metricId: row.metricKey })}
          <li data-resource-state={row.availability} data-resource-connection={row.connectionId}>
            <h4>{metric}</h4>
            {@render rowScope(row.providerId, row.connectionId, row.connectionLabel, row.scopeId, row.resourceName)}
            <p class="table-secondary">{t(locale, row.kind === 'free_tier' ? 'providerDashboard.quotaFree' : 'providerDashboard.quotaIncluded')}</p>
            {@render allowanceValues(row.used, row.limit, row.utilizationPercent, row.unit, row.currency, metric)}
            {#if row.resetAt}
              <p class="table-secondary">{t(locale, 'metric.resetAt')} · {@render instant(row.resetAt)}</p>
            {:else if row.windowEnd}
              <p class="table-secondary">{t(locale, 'metric.periodEnd')} · {@render instant(row.windowEnd)}</p>
            {/if}
            <p class="table-secondary">{t(locale, 'metric.observed')} · {@render instant(row.observedAt)}</p>
          </li>
        {/each}
      </ul>
      {#if freeQuotas.more}<p class="resource-note">{t(locale, 'dashboard.moreInReport')}</p>{/if}
    {:else}
      <p class="resource-note">{t(locale, 'dashboard.freeQuotasEmpty')}</p>
    {/if}
  </section>
{/snippet}

<section class="panel" id="dashboard-resource-outlook" aria-labelledby="dashboard-resource-outlook-title"
  data-overview-resource-state={scope?.state} data-overview-resource-provider={scope?.providerId}
  data-overview-resource-connection={scope?.connection?.id}>
  <header class="panel-heading">
    {#if scope}
      <div class="resource-scope">
        <h2 id="dashboard-resource-outlook-title">{t(locale, 'dashboard.resourceOutlook')}</h2>
        {#if scope.providerId || scope.connection}
          <p>
            {#if scope.providerId}{providerName(locale, scope.providerId)}{/if}
            {#if scope.providerId && scope.connection} · {/if}
            {#if scope.connection}
              <a href={'/connections/' + encodeURIComponent(scope.connection.id)}>{scope.connection.label}</a>
            {/if}
          </p>
        {/if}
      </div>
    {:else}
      <h2 id="dashboard-resource-outlook-title">{t(locale, 'dashboard.resourceOutlook')}</h2>
    {/if}
  </header>
  {#if scope && scope.state !== 'ready'}
    <p class="panel-empty" role="status">
      {t(locale, scopeMessages[scope.state])}
      {#if scope.state === 'no_connection'}
        <a href="/connections#add-connection">{t(locale, 'dashboard.connect')}</a>
      {/if}
    </p>
  {:else if scope && !displayedSections}
    <p class="panel-empty" role="status">{t(locale, readFailed ? 'dashboard.resourceUnavailable' : 'overviewResource.empty')}</p>
  {:else}
    <div class="resource-grid" style:--resource-columns={scope ? displayedSections : undefined}>
      {#if showBalance}{@render balanceSection()}{/if}
      {#if showAllowance}{@render allowanceSection()}{/if}
      {#if showQuota}{@render quotaSection()}{/if}
    </div>
    {#if scope && readFailed}
      <p class="panel-note" role="status">{t(locale, 'overviewResource.partial')}</p>
    {/if}
  {/if}
  {#if scope?.state === 'ready' && scope.currency}
    <p class="panel-note">{t(locale, 'overviewResource.currency')}</p>
  {/if}
</section>

<style>
  .resource-scope { min-inline-size: 0; overflow-wrap: anywhere; }
  .resource-grid { display: grid; }
  .resource-grid > section { min-inline-size: 0; overflow-wrap: anywhere; }
  .resource-grid > section + section { border-block-start: 1px solid var(--border); }
  .resource-heading {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    flex-wrap: wrap;
    gap: .3rem .7rem;
    padding: .85rem 1rem .5rem;
  }
  .resource-heading h3 { font-size: .95rem; }
  .resource-heading a { font-size: .85rem; }
  .resource-list { margin: 0; padding: 0; list-style: none; }
  .resource-list > li { display: grid; gap: .22rem; padding: .65rem 1rem; }
  .resource-list > li + li { border-block-start: 1px solid var(--border); }
  .resource-list h4 { margin: 0; font-size: .92rem; font-weight: 600; }
  .resource-values {
    display: flex;
    flex-wrap: wrap;
    gap: .35rem .8rem;
    margin-block: .15rem;
    font-size: .85rem;
  }
  .resource-values dt, .resource-note { color: var(--muted); }
  .resource-values dd { font-weight: 630; font-variant-numeric: tabular-nums; }
  progress { display: block; inline-size: 6rem; max-inline-size: 100%; block-size: .45rem; margin-block-start: .2rem; accent-color: var(--primary); }
  progress.over-limit { accent-color: var(--warning); }
  .resource-note { margin: 0 1rem .75rem; font-size: .85rem; }
  @media (min-width: 950px) {
    .resource-grid { grid-template-columns: repeat(var(--resource-columns, 3), minmax(0, 1fr)); }
    .resource-grid > section + section { border-block-start: 0; border-inline-start: 1px solid var(--border); }
  }
</style>
