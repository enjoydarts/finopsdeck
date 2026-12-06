<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatCalendarDate, formatNumber, t, type PlainMessageKey } from '$lib/i18n';
  import { findProviderContract, providerText } from '$lib/providers';
  import { metricName } from '$lib/ui/measurements';
  import { vercelProductSku } from '$lib/vercel-product-id';
  import GitHubSpendDrivers from './GitHubSpendDrivers.svelte';
  import OpenAiArchiveComparison from './OpenAiArchiveComparison.svelte';
  import OpenRouterSpendDrivers from './OpenRouterSpendDrivers.svelte';
  import VercelSpendDrivers from './VercelSpendDrivers.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  let locale = $derived(data.locale);
  let report = $derived(data.report);
  let selectedProvider = $derived(report.provider);
  let selectedPeriod = $derived(report.period);
  let showConnections = $derived(data.selectableConnection && selectedProvider === report.provider);
  let oci = $derived(report.provider === 'oci');
  let moonshot = $derived(report.provider === 'moonshot');
  let moonshotProductsFocused = $derived(moonshot && data.focus?.dimension === 'services');
  let vercel = $derived(report.provider === 'vercel');
  let aimlapi = $derived(report.provider === 'aimlapi');
  let selectedConnectionId = $derived(data.connectionId ?? (oci || moonshot || vercel || aimlapi ? report.connection?.id : undefined));
  let fullReportLink = $derived('/costs/changes?' + new URLSearchParams({
    provider: report.provider, period: report.period, ...(selectedConnectionId ? { connectionId: selectedConnectionId } : {})
  }));
  let providerName = $derived(providerText(locale, report.provider, 'name'));
  let cloudflare = $derived(report.provider === 'cloudflare');
  let openai = $derived(report.provider === 'openai');
  let archiveComparison = $derived('openAiArchive' in report ? report.openAiArchive : undefined);
  let github = $derived(report.provider === 'github');
  let openRouter = $derived(report.provider === 'openrouter');
  let productBreakdown = $derived(cloudflare || github);
  const spendLabel = $derived(openRouter ? 'costChanges.openRouterReportedSpend' : cloudflare ? 'costChanges.cloudflareMetered'
    : vercel ? 'providerDashboard.billed' : moonshot ? 'providerDashboard.reported'
      : aimlapi ? 'forecast.aimlapiMonthAccuracyActual' : null);
  let reportingTimeZone = $derived(report.reportingTimeZone ?? 'UTC');
  let requireConnection = $derived(oci || github || openRouter || moonshot || vercel || aimlapi);
  let hasSelectedConnection = $derived(data.connections.some(connection => connection.id === selectedConnectionId));
  let chooseConnection = $derived(data.connections.length > 1 ||
    (requireConnection && data.connections.length === 1 && (data.invalidConnection || (data.connectionId !== null && !hasSelectedConnection))));
  let missingOpenRouterBreakdown = $derived(openRouter && (data.focus
    ? data.focus.dimension === 'services' && data.focus.state === 'unavailable'
    : report.comparisons.some(comparison =>
      (!comparison.services.items.length && (openRouterCoverage(comparison, 'services') ?? 'unavailable') === 'unavailable') ||
      (!comparison.resources.items.length && (openRouterCoverage(comparison, 'resources') ?? 'unavailable') === 'unavailable'))));
  let missingAimlapiModels = $derived(aimlapi && !data.focus &&
    report.comparisons.some(comparison => aimlapiModelStatus(comparison) === 'unavailable'));
  let missingMoonshotProducts = $derived(moonshot && (data.focus
    ? moonshotProductsFocused && data.focus.state === 'unavailable'
    : report.gaps.length > 0 || report.comparisons.some(comparison => moonshotProductStatus(comparison) === 'unavailable')));
  let historyLink = $derived(report.connection &&
    data.connections.some(connection => connection.id === report.connection?.id && connection.status !== 'paused')
    ? '/connections/' + encodeURIComponent(report.connection.id) + '#history-import-title' : null);
  let sourceLink = $derived.by(() => {
    if (!report.connection) return null;
    const query = new URLSearchParams({ connection: report.connection.id });
    if (data.selectableConnection) {
      if (data.focus) query.set('currency', data.focus.currency);
      if (report.windows) {
        query.set('from', report.windows.previous.start.slice(0, 10));
        query.set('to', inclusiveEnd(report.windows.current));
      }
    }
    if (moonshot || vercel || aimlapi) query.set('section', 'billing');
    if (aimlapi) query.set('currency', 'USD');
    return '/dashboards/' + encodeURIComponent(report.provider) + '?' + query;
  });

  type Comparison = PageProps['data']['report']['comparisons'][number];
  type Breakdown = NonNullable<Comparison['projects']>;
  type Window = NonNullable<PageProps['data']['report']['windows']>['current'];

  const moonshotProductSource = findProviderContract('moonshot')?.metrics
    .find(metric => metric.key === 'moonshot.daily_product_fee')?.sourceDocsUrl;
  const periodKeys = {
    day: 'costChanges.day',
    week: 'costChanges.week',
    monthToDate: 'costChanges.monthToDate',
    month: 'costChanges.month'
  } as const;
  const statusKeys = {
    no_connection: 'costChanges.noConnection',
    ambiguous_scope: 'costChanges.ambiguous',
    unavailable: 'costChanges.unavailable',
    too_many: 'costChanges.tooMany'
  } as const;
  let statusKey = $derived.by((): PlainMessageKey | null => {
    if (report.state === 'ready') return null;
    if (oci && report.state === 'ambiguous_scope') {
      return !hasSelectedConnection && chooseConnection ? 'costChanges.ociChooseConnection' : 'costChanges.ociMixedTenancy';
    }
    if (oci && report.state === 'no_connection' && data.connectionId) return 'alertRules.ociAnomalyInvalid';
    if (openRouter && chooseConnection && (data.invalidConnection || report.state === 'ambiguous_scope')) {
      return 'costChanges.openRouterChooseConnection';
    }
    if ((github || moonshot || vercel || aimlapi) && data.invalidConnection) return 'error.invalidForm';
    if (aimlapi && report.state === 'ambiguous_scope' && chooseConnection && !hasSelectedConnection) {
      return 'anomaly.aimlapiChooseConnection';
    }
    if (moonshot && (report.state === 'no_connection' || report.state === 'unavailable' && report.windows && !report.gaps.length)) {
      return 'costChanges.moonshotNoBilling';
    }
    return statusKeys[report.state];
  });
  const breakdownKeys = $derived({
    projects: ['projects.title', 'projects.project', oci ? 'costChanges.residual' : 'projects.unassigned'],
    services: [openRouter ? 'costChanges.openRouterProviders' : productBreakdown || moonshot || vercel ? 'providerDashboard.billingProducts' : 'costChanges.services',
      openRouter ? 'costChanges.openRouterProvider' : productBreakdown || moonshot || vercel ? 'costChanges.product' : 'costChanges.service', 'costChanges.residual'],
    vercelTeams: ['costChanges.vercelTeams', 'costChanges.vercelTeam', 'costChanges.vercelTeamUnallocated'],
    resources: [openRouter || aimlapi ? 'costChanges.openRouterModels' : cloudflare ? 'costChanges.cloudflareZones' : 'costChanges.resources',
      openRouter || aimlapi ? 'costChanges.openRouterModel' : cloudflare ? 'costChanges.cloudflareZone' : 'metric.resource',
      cloudflare ? 'costChanges.cloudflareZoneUnattributed' : aimlapi ? 'costChanges.aimlapiModelResidual' : 'costChanges.residual']
  } as const);

  const dayMilliseconds = 86_400_000;
  function inclusiveEnd(window: Window) {
    return new Date(Date.parse(window.end) - dayMilliseconds).toISOString().slice(0, 10);
  }
  function daysIn(window: Window) {
    return (Date.parse(window.end) - Date.parse(window.start)) / dayMilliseconds;
  }
  function amount(value: string, currency: string) {
    return formatAlertValue(locale, value, currency, 'money');
  }
  function openRouterCoverage(comparison: Comparison, dimension: 'services' | 'resources') {
    if (dimension === 'services' && 'openRouterProviderCoverage' in comparison) return comparison.openRouterProviderCoverage;
    if (dimension === 'resources' && 'openRouterModelCoverage' in comparison) return comparison.openRouterModelCoverage;
  }
  function aimlapiModelStatus(comparison: Comparison) {
    return ('aimlapiModelCoverage' in comparison ? comparison.aimlapiModelCoverage : undefined) ?? 'unavailable';
  }
  function moonshotProductStatus(comparison: Comparison) {
    return ('moonshotProductCoverage' in comparison ? comparison.moonshotProductCoverage : undefined) ?? 'unavailable';
  }
</script>

<svelte:head>
  <title>{t(locale, 'costChanges.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href="/costs">{t(locale, 'costs.title')}</a>
    <h1>{t(locale, 'costChanges.title')}</h1>
    <p class="page-description">{t(locale, 'costChanges.description')}</p>
  </div>
  <a class="button button-secondary" href="/costs/changes/oci-reports">{t(locale, 'ociCostReport.title')}</a>
</header>

<form class="panel filter-bar" action="/costs/changes" method="GET" aria-label={t(locale, 'common.filters')}>
  <label class="field">
    <span>{t(locale, 'common.provider')}</span>
    <select name="provider" bind:value={selectedProvider}>
      {#each data.providers as provider (provider)}
        <option value={provider}>{providerText(locale, provider, 'name')}</option>
      {/each}
    </select>
  </label>
  {#if showConnections && chooseConnection}
    <label class="field">
      <span>{t(locale, 'common.connection')}</span>
      <select name="connectionId" value={requireConnection && !hasSelectedConnection ? '' : selectedConnectionId ?? ''} required={requireConnection}>
        <option value="" disabled={requireConnection}>{t(locale, 'costChanges.chooseConnection')}</option>
        {#each data.connections as connection (connection.id)}
          <option value={connection.id}>{connection.label}</option>
        {/each}
      </select>
    </label>
  {:else if showConnections && hasSelectedConnection}
    <input type="hidden" name="connectionId" value={selectedConnectionId} />
  {/if}
  <label class="field">
    <span>{t(locale, 'common.period')}</span>
    <select name="period" bind:value={selectedPeriod}>
      {#each data.periods as period (period)}
        <option value={period}>{t(locale, periodKeys[period])}</option>
      {/each}
    </select>
  </label>
  {#if oci && data.focus && selectedProvider === 'oci' && selectedPeriod === 'monthToDate'}
    <input type="hidden" name="currency" value={data.focus.currency} />
    <input type="hidden" name="dimension" value={data.focus.dimension} />
  {/if}
  <button class="button button-secondary" type="submit">{t(locale, 'common.apply')}</button>
  {#if data.focus}
    <a class="button button-secondary" href={fullReportLink}>{t(locale, 'common.clear')}</a>
  {/if}
</form>

{#snippet windowDates(window: Window)}
  {@const start = window.start.slice(0, 10)}
  {@const end = inclusiveEnd(window)}
  <time datetime={start}>{formatCalendarDate(locale, start)}</time>
  {#if end !== start}
    <span aria-hidden="true"> – </span>
    <time datetime={end}>{formatCalendarDate(locale, end)}</time>
  {/if}
{/snippet}

{#snippet breakdown(group: Breakdown, currency: string, dimension: keyof typeof breakdownKeys)}
  {@const headingId = 'cost-change-' + currency + '-' + dimension}
  {@const [heading, name, remainder] = breakdownKeys[dimension]}
  {@const noTaggedZones = cloudflare && dimension === 'resources' && group.items.length === 0}
  {@const moonshotProducts = moonshot && dimension === 'services'}
  <section class="comparison-breakdown" aria-labelledby={headingId}>
    <h3 id={headingId}>{t(locale, heading)}</h3>
    {#if noTaggedZones}
      <p class="panel-note">{t(locale, 'costChanges.cloudflareZonesUntagged')}</p>
    {:else if (oci || aimlapi) && dimension === 'projects'}
      <p class="panel-note">{t(locale, 'costChanges.aimlapiProjectHelp')}</p>
    {:else if vercel && dimension === 'projects'}
      <p class="panel-note">{t(locale, 'costChanges.vercelProjectHelp')}</p>
    {:else if dimension === 'vercelTeams'}
      <p class="panel-note">{t(locale, 'costChanges.vercelTeamHelp')}</p>
    {/if}
    {#if moonshotProducts && group.items.length === 0}
      <p class="panel-note" data-moonshot-product-zero>{t(locale, 'costChanges.moonshotProductZero')}</p>
    {:else}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
      <div class="table-scroll" role="region" aria-labelledby={headingId} tabindex="0">
        <table class="comparison-table" aria-labelledby={headingId}>
          <thead>
            <tr>
              <th scope="col">{t(locale, name)}</th>
              <th scope="col">{t(locale, 'costChanges.current')}</th>
              <th scope="col">{t(locale, 'costChanges.previous')}</th>
              <th scope="col">{t(locale, 'metric.delta')}</th>
            </tr>
          </thead>
          <tbody>
            {#each group.items as item (item.id)}
              <tr data-vercel-cost-item={vercel ? item.id : undefined} data-moonshot-product-item={moonshotProducts ? item.id : undefined}>
                <th scope="row">
                  {cloudflare && dimension === 'services'
                    ? metricName(locale, { providerId: report.provider, metricId: item.id }) : item.label}
                  {#if vercel && (dimension === 'services' || dimension === 'vercelTeams')}
                    <bdi class="table-secondary" data-vercel-billing-identity>
                      {dimension === 'services' ? vercelProductSku(item.id) : item.id}
                    </bdi>
                  {/if}
                </th>
                <td class="numeric-value">{amount(item.current, currency)}</td>
                <td class="numeric-value">{amount(item.previous, currency)}</td>
                <td class="numeric-value">{amount(item.delta, currency)}</td>
              </tr>
            {/each}
            {#if dimension === 'projects' || dimension === 'vercelTeams' || noTaggedZones ||
              (openRouter || aimlapi || vercel) && !group.items.length ||
              group.residual.current !== '0' || group.residual.previous !== '0'}
              <tr data-vercel-cost-residual={vercel ? dimension : undefined}>
                <th scope="row">{t(locale, remainder)}</th>
                <td class="numeric-value">{amount(group.residual.current, currency)}</td>
                <td class="numeric-value">{amount(group.residual.previous, currency)}</td>
                <td class="numeric-value">{amount(group.residual.delta, currency)}</td>
              </tr>
            {/if}
          </tbody>
        </table>
      </div>
    {/if}
    {#if moonshotProducts && moonshotProductSource}
      <p class="panel-note">
        <a href={moonshotProductSource} data-moonshot-product-source>{t(locale, 'costChanges.moonshotProductSource')}</a>
      </p>
    {/if}
  </section>
{/snippet}

{#snippet unavailableBreakdown(currency: string, dimension: keyof typeof breakdownKeys, message: PlainMessageKey)}
  {@const headingId = 'cost-change-' + currency + '-' + dimension}
  <section class="comparison-breakdown" aria-labelledby={headingId}>
    <h3 id={headingId}>{t(locale, breakdownKeys[dimension][0])}</h3>
    <p class="panel-note" role="status">{t(locale, message)}</p>
  </section>
{/snippet}

{#snippet vercelHistoryHint(href: string)}
  <p class="panel-note">
    {t(locale, 'costChanges.vercelHistoryHint')}
    <a {href} data-vercel-comparison-history>{t(locale, 'history.title')}</a>
  </p>
{/snippet}

<section class="panel panel-detail" aria-labelledby="cost-change-periods" data-aimlapi-cost-comparison={aimlapi ? '' : undefined}
  data-oci-comparison-state={oci ? report.state : undefined}>
  <header class="panel-heading">
    <div>
      <h2 id="cost-change-periods">{providerName}</h2>
      {#if report.connection}<p>{report.connection.label}</p>{/if}
      {#if cloudflare}<p>{t(locale, 'providerDashboard.cloudflareBillingScope')}</p>{/if}
      {#if openai}<p>{t(locale, 'costChanges.openaiReporting')}</p>{/if}
      {#if github}<p>{t(locale, 'costChanges.githubManualReporting')}</p>{/if}
      {#if openRouter}<p>{t(locale, 'costChanges.openRouterReporting')}</p>{/if}
      {#if moonshot}<p>{t(locale, 'costChanges.moonshotReporting')}</p>{/if}
      {#if vercel}<p>{t(locale, 'costChanges.vercelReporting')}</p>{/if}
      {#if aimlapi}
        <p>{t(locale, 'providers.verificationExperimental')} · {t(locale, 'costChanges.aimlapiReporting')}</p>
      {/if}
    </div>
    {#if sourceLink}
      <a href={sourceLink} data-vercel-comparison-source={vercel ? '' : undefined}
        data-aimlapi-comparison-source={aimlapi ? '' : undefined}
        data-oci-comparison-source={oci ? '' : undefined}>{t(locale, 'costChanges.source')}</a>
    {/if}
  </header>
  {#if report.windows}
    <dl class="data-facts">
      <div>
        <dt>{t(locale, 'costChanges.current')}</dt>
        <dd>{@render windowDates(report.windows.current)} <span>{reportingTimeZone}</span></dd>
      </div>
      <div>
        <dt>{t(locale, 'costChanges.previous')}</dt>
        <dd>{@render windowDates(report.windows.previous)} <span>{reportingTimeZone}</span></dd>
      </div>
    </dl>
  {/if}
  {#if statusKey}
    <div class="panel-empty">
      <p role="status">{t(locale, statusKey)}</p>
      {#if statusKey === 'costChanges.moonshotNoBilling' && selectedConnectionId && hasSelectedConnection}
        <a class="button button-secondary mt-3" href={'/connections/' + encodeURIComponent(selectedConnectionId)}>
          {t(locale, 'common.details')}
        </a>
      {:else if vercel && report.state === 'unavailable' && historyLink}
        <a class="button button-secondary mt-3" href={historyLink}>{t(locale, 'history.title')}</a>
      {:else if report.state === 'no_connection' && !(openRouter ? chooseConnection : data.invalidConnection) &&
        (!oci || !data.connectionId) && (!(moonshot || vercel || aimlapi) || !data.connections.length)}
        <a class="button button-secondary mt-3" href={'/connections/new/' + encodeURIComponent(report.provider)}>
          {t(locale, 'connections.add')}
        </a>
      {/if}
    </div>
  {/if}
  {#if (cloudflare || openRouter) && report.connection &&
    (report.state !== 'ready' || report.gaps.length || missingOpenRouterBreakdown)}
    <p class="panel-note">
      {t(locale, openRouter ? 'costChanges.openRouterHistoryHint' : 'costChanges.cloudflareHistoryHint')}
      {#if historyLink}
        <a href={historyLink}>{t(locale, 'history.title')}</a>
      {/if}
    </p>
  {/if}
  {#if data.ociHistoryHref}
    <p class="panel-note">
      {t(locale, 'costChanges.ociHistoryHint')}
      <a href={data.ociHistoryHref} data-oci-comparison-history>{t(locale, 'history.title')}</a>
    </p>
  {/if}
  {#if aimlapi && historyLink && (report.state === 'unavailable' || report.gaps.length || missingAimlapiModels)}
    <p class="panel-note">
      {t(locale, 'costChanges.aimlapiHistoryHint')}
      <a href={historyLink}>{t(locale, 'history.title')}</a>
    </p>
  {/if}
  {#if missingMoonshotProducts && historyLink && report.windows}
    <p class="panel-note">
      {t(locale, 'costChanges.moonshotProductHistoryHint')}
      <a href={historyLink} data-moonshot-comparison-history>{t(locale, 'history.title')}</a>
    </p>
  {/if}
</section>

{#if openai && selectedProvider === 'openai' && (data.archiveOptions || archiveComparison)}
  <OpenAiArchiveComparison {locale} {archiveComparison} options={data.archiveOptions} period={report.period}
    connectionId={report.connection?.id ?? data.connectionId} {fullReportLink} />
{/if}

{#if report.windows && report.gaps.length}
  {@const currentDays = daysIn(report.windows.current)}
  {@const previousDays = daysIn(report.windows.previous)}
  <section class="panel" aria-labelledby="cost-change-coverage">
    <header class="panel-heading">
      <div>
        <h2 id="cost-change-coverage">{t(locale, 'costChanges.coverage')}</h2>
        <p>{t(locale, 'costChanges.coverageHelp')}</p>
      </div>
    </header>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby="cost-change-coverage" tabindex="0">
      <table class="comparison-table" aria-labelledby="cost-change-coverage">
        <thead>
          <tr>
            <th scope="col">{t(locale, 'common.currency')}</th>
            <th scope="col">{t(locale, 'costChanges.current')}</th>
            <th scope="col">{t(locale, 'costChanges.previous')}</th>
          </tr>
        </thead>
        <tbody>
          {#each report.gaps as gap (gap.currency)}
            <tr>
              <th scope="row">{gap.currency}</th>
              <td class="numeric-value">{formatNumber(locale, gap.currentObservedDays)} / {formatNumber(locale, currentDays)}</td>
              <td class="numeric-value">{formatNumber(locale, gap.previousObservedDays)} / {formatNumber(locale, previousDays)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </section>
{/if}

{#each report.comparisons as comparison (comparison.currency)}
  {@const currency = comparison.currency}
  {@const headingId = 'cost-change-' + currency}
  {@const conversion = report.fx?.comparisons.find(row => row.currency === currency)}
  {@const displayCurrency = data.displayCurrency}
  {@const zoneCoverage = 'cloudflareZoneCoverage' in comparison ? comparison.cloudflareZoneCoverage : undefined}
  {@const providerCoverage = openRouterCoverage(comparison, 'services')}
  {@const modelCoverage = openRouterCoverage(comparison, 'resources')}
  {@const projectCoverage = 'openRouterProjectCoverage' in comparison ? comparison.openRouterProjectCoverage : undefined}
  {@const aimlapiModelCoverage = aimlapi && !data.focus ? aimlapiModelStatus(comparison) : undefined}
  {@const aimlapiProjectCoverage = aimlapi && !data.focus
    ? ('aimlapiProjectCoverage' in comparison ? comparison.aimlapiProjectCoverage : undefined) ?? 'unavailable' : undefined}
  {@const moonshotProductCoverage = moonshot && (!data.focus || moonshotProductsFocused)
    ? moonshotProductStatus(comparison) : undefined}
  {@const vercelProductCoverage = vercel && (!data.focus || data.focus.dimension === 'services')
    ? ('vercelProductCoverage' in comparison ? comparison.vercelProductCoverage : undefined) ?? 'unavailable' : undefined}
  {@const vercelTeamCoverage = vercel && !data.focus
    ? ('vercelTeamCoverage' in comparison ? comparison.vercelTeamCoverage : undefined) ?? 'unavailable' : undefined}
  <section class="panel" aria-labelledby={headingId} data-cost-change-focus={data.focus?.dimension}
    data-cost-change-focus-state={moonshotProductsFocused ? data.focus?.state : undefined}
    data-moonshot-product-coverage={moonshotProductCoverage}
    data-aimlapi-model-coverage={aimlapiModelCoverage} data-aimlapi-project-coverage={aimlapiProjectCoverage}
    data-vercel-product-coverage={vercelProductCoverage} data-vercel-team-coverage={vercelTeamCoverage}>
    <header class="panel-heading">
      <h2 id={headingId}>{spendLabel ? t(locale, spendLabel) + ' · ' + currency : currency}</h2>
    </header>
    <dl class="data-facts">
      <div>
        <dt>{t(locale, 'costChanges.current')}</dt>
        <dd class="numeric-value">{amount(comparison.current, currency)}</dd>
      </div>
      <div>
        <dt>{t(locale, 'costChanges.previous')}</dt>
        <dd class="numeric-value">{amount(comparison.previous, currency)}</dd>
      </div>
      <div>
        <dt>{t(locale, 'metric.delta')}</dt>
        <dd class="numeric-value">{amount(comparison.delta, currency)}</dd>
      </div>
    </dl>
    {#if openRouter && currency === 'USD' && 'openRouterSpendDrivers' in comparison && comparison.openRouterSpendDrivers}
      <OpenRouterSpendDrivers {locale} drivers={comparison.openRouterSpendDrivers} />
    {/if}
    {#if github && currency === 'USD' && 'githubSpendDrivers' in comparison && comparison.githubSpendDrivers}
      <GitHubSpendDrivers {locale} drivers={comparison.githubSpendDrivers} delta={comparison.delta} />
    {/if}
    {#if vercel && !data.focus && currency === 'USD' && 'vercelSpendDrivers' in comparison && comparison.vercelSpendDrivers}
      <VercelSpendDrivers {locale} drivers={comparison.vercelSpendDrivers} />
    {/if}
    {#if !data.focus && displayCurrency !== currency}
      {@const fxHeading = headingId + '-fx'}
      <section class="comparison-breakdown" aria-labelledby={fxHeading}>
        <h3 id={fxHeading}>{t(locale, 'costChanges.fxHeading', {currency:displayCurrency})}</h3>
        {#if conversion?.state === 'ready'}
          <dl class="data-facts">
            <div>
              <dt>{t(locale, 'costChanges.current')}</dt>
              <dd class="numeric-value">{amount(conversion.current, displayCurrency)}</dd>
            </div>
            <div>
              <dt>{t(locale, 'costChanges.previous')}</dt>
              <dd class="numeric-value">{amount(conversion.previous, displayCurrency)}</dd>
            </div>
            <div>
              <dt>{t(locale, 'metric.delta')}</dt>
              <dd class="numeric-value">{amount(conversion.delta, displayCurrency)}</dd>
            </div>
            <div>
              <dt>{t(locale, 'costChanges.fxNative')}</dt>
              <dd class="numeric-value">{amount(conversion.constantRateDelta, displayCurrency)}</dd>
            </div>
            <div>
              <dt>{t(locale, 'costChanges.fxEffect')}</dt>
              <dd class="numeric-value">{amount(conversion.fxEffect, displayCurrency)}</dd>
            </div>
          </dl>
          <details class="fx-details">
            <summary id={headingId + '-rates'}>{t(locale, 'costChanges.fxRates')}</summary>
            <p>{t(locale, 'costChanges.fxMethod')}</p>
            <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
            <div class="table-scroll" role="region" aria-labelledby={headingId + '-rates'} tabindex="0">
              <table aria-labelledby={headingId + '-rates'}>
                <thead>
                  <tr>
                    <th scope="col">{t(locale, 'costChanges.fxCostDate')}</th>
                    <th scope="col">{t(locale, 'costChanges.fxRateDate')}</th>
                    <th scope="col">{t(locale, 'costChanges.fxRate')}</th>
                    <th scope="col">{t(locale, 'costChanges.fxRateSource')}</th>
                  </tr>
                </thead>
                <tbody>
                  {#each conversion.rates as rate (rate.date)}
                    <tr>
                      <th scope="row">
                        <time datetime={rate.date}>{formatCalendarDate(locale, rate.date)}</time>
                        {#if rate.date === conversion.referenceDate}
                          <small class="block">{t(locale, 'costChanges.fxReference')}</small>
                        {/if}
                      </th>
                      <td><time datetime={rate.rateDate}>{formatCalendarDate(locale, rate.rateDate)}</time></td>
                      <td class="numeric-value">{formatNumber(locale, rate.rate, {maximumFractionDigits:18})}</td>
                      <td>{rate.source}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </details>
        {:else if conversion?.state === 'missing_rate'}
          {@const dates = new Intl.ListFormat(locale).format(conversion.missingDates.map(date => formatCalendarDate(locale, date)))}
          <p class="fx-details" role="status">{t(locale, 'costChanges.fxUnavailable', {date:dates})}</p>
        {:else}
          <p class="fx-details" role="status">{t(locale, 'costChanges.fxLimit')}</p>
        {/if}
      </section>
    {/if}
    {#if openRouter && !data.focus && projectCoverage !== 'complete'}
      {@render unavailableBreakdown(currency, 'projects', projectCoverage === 'too_many'
        ? 'costChanges.tooMany' : 'costChanges.openRouterBreakdownsUnavailable')}
    {:else if aimlapiProjectCoverage && aimlapiProjectCoverage !== 'complete'}
      {@render unavailableBreakdown(currency, 'projects', aimlapiProjectCoverage === 'too_many'
        ? 'costChanges.tooMany' : 'costChanges.aimlapiProjectUnavailable')}
    {:else if comparison.projects && (!data.focus || data.focus.dimension === 'projects' && data.focus.state === 'ready')}
      {@render breakdown(comparison.projects, currency, 'projects')}
    {/if}
    {#if moonshotProductCoverage}
      {#if moonshotProductCoverage === 'complete'}
        {@render breakdown(comparison.services, currency, 'services')}
      {:else}
        {@render unavailableBreakdown(currency, 'services', moonshotProductCoverage === 'too_many'
          ? 'costChanges.tooMany' : 'costChanges.moonshotProductUnavailable')}
      {/if}
    {:else if vercelProductCoverage && vercelTeamCoverage}
      {#if vercelProductCoverage === 'complete'}
        {@render breakdown(comparison.services, currency, 'services')}
      {:else}
        {@render unavailableBreakdown(currency, 'services', vercelProductCoverage === 'too_many'
          ? 'costChanges.tooMany' : 'costChanges.vercelProductUnavailable')}
      {/if}
      {#if vercelTeamCoverage === 'complete' && 'vercelTeams' in comparison && comparison.vercelTeams}
        {@render breakdown(comparison.vercelTeams, currency, 'vercelTeams')}
      {:else}
        {@render unavailableBreakdown(currency, 'vercelTeams', vercelTeamCoverage === 'too_many'
          ? 'costChanges.tooMany' : 'costChanges.vercelTeamUnavailable')}
      {/if}
      {#if historyLink && (vercelProductCoverage === 'unavailable' || vercelTeamCoverage === 'unavailable')}
        {@render vercelHistoryHint(historyLink)}
      {/if}
    {:else if !aimlapi && (!data.focus || data.focus.dimension === 'services' && data.focus.state === 'ready') &&
      (comparison.services.items.length || openRouter && (providerCoverage === 'complete' || data.focus) ||
        vercelProductCoverage === 'complete')}
      {@render breakdown(comparison.services, currency, 'services')}
    {:else if openRouter && !data.focus}
      {@render unavailableBreakdown(currency, 'services', providerCoverage === 'too_many'
        ? 'costChanges.tooMany' : 'costChanges.openRouterBreakdownsUnavailable')}
    {:else if productBreakdown && !data.focus}
      <section class="comparison-breakdown">
        <h3>{t(locale, 'providerDashboard.billingProducts')}</h3>
        <p class="panel-note" role="status">
          {t(locale, github ? 'costChanges.githubProductsUnavailable' : 'costChanges.cloudflareProductsUnavailable')}
        </p>
      </section>
    {:else if openai && !data.focus}
      <section class="comparison-breakdown">
        <h3>{t(locale, 'costChanges.services')}</h3>
        <p class="panel-note">{t(locale, 'costChanges.openaiBreakdownsUnavailable')}</p>
      </section>
    {/if}
    {#if vercel && !data.focus && !comparison.resources.items.length}
      {@render unavailableBreakdown(currency, 'resources', 'costChanges.vercelResourceUnavailable')}
    {:else if !data.focus}
      {#if cloudflare ? zoneCoverage === 'complete' : aimlapi ? aimlapiModelCoverage === 'complete'
        : comparison.resources.items.length || openRouter && modelCoverage === 'complete'}
        {@render breakdown(comparison.resources, currency, 'resources')}
      {:else if openRouter}
        {@render unavailableBreakdown(currency, 'resources', modelCoverage === 'too_many'
          ? 'costChanges.tooMany' : 'costChanges.openRouterBreakdownsUnavailable')}
      {:else if aimlapi}
        {@render unavailableBreakdown(currency, 'resources', aimlapiModelCoverage === 'too_many'
          ? 'costChanges.tooMany' : 'costChanges.aimlapiModelUnavailable')}
      {:else if cloudflare}
        {@const zoneHeadingId = headingId + '-resources'}
        <section class="comparison-breakdown" aria-labelledby={zoneHeadingId}>
          <h3 id={zoneHeadingId}>{t(locale, 'costChanges.cloudflareZones')}</h3>
          {#if zoneCoverage === 'too_many'}
            <p class="panel-note" role="status">{t(locale, 'costChanges.tooMany')}</p>
          {:else}
            <p class="panel-note" role="status">
              {t(locale, 'costChanges.cloudflareZonesUnavailable')}
              {t(locale, 'costChanges.cloudflareZonesHistoryHint')}
              {#if historyLink}
                <a href={historyLink}>{t(locale, 'history.title')}</a>
              {/if}
            </p>
          {/if}
        </section>
      {/if}
    {/if}
  </section>
{/each}

{#if data.focus && data.focus.state !== 'ready' && (!moonshotProductsFocused || !report.comparisons.length)}
  {@const headingId = 'cost-change-' + data.focus.currency + '-' + data.focus.dimension}
  {@const vercelProducts = vercel && data.focus.dimension === 'services'}
  <section class="panel" aria-labelledby={headingId} data-cost-change-focus={data.focus.dimension}
    data-cost-change-focus-state={data.focus.state}
    data-moonshot-product-coverage={moonshotProductsFocused ? data.focus.state : undefined}>
    <header class="panel-heading">
      <h2 id={headingId}>{t(locale, breakdownKeys[data.focus.dimension][0])} · {data.focus.currency}</h2>
    </header>
    <p class="panel-empty" role="status">
      {t(locale, data.focus.state === 'too_many' ? 'costChanges.tooMany' : cloudflare && data.focus.dimension === 'services'
        ? 'costChanges.cloudflareProductsUnavailable' : github && data.focus.dimension === 'services'
          ? 'costChanges.githubProductsUnavailable' : openRouter && data.focus.dimension === 'services'
            ? 'costChanges.openRouterBreakdownsUnavailable' : aimlapi && data.focus.dimension === 'projects'
              ? 'costChanges.aimlapiProjectUnavailable' : moonshotProductsFocused
                ? 'costChanges.moonshotProductUnavailable' : vercelProducts
                  ? 'costChanges.vercelProductUnavailable' : 'dashboard.breakdownUnavailable')}
    </p>
    {#if vercelProducts && historyLink && data.focus.state === 'unavailable'}
      {@render vercelHistoryHint(historyLink)}
    {/if}
  </section>
{/if}

<style>
  .comparison-breakdown {
    border-block-start: 1px solid var(--border);
  }

  .comparison-breakdown h3 {
    padding: 1rem;
  }

  .comparison-table thead th:not(:first-child) {
    text-align: end;
  }

  .fx-details {
    padding: 0.75rem 1rem;
  }

  .fx-details p {
    margin-block: 0.5rem;
  }

  .data-facts dd {
    min-inline-size: 0;
    overflow-wrap: anywhere;
  }
</style>
