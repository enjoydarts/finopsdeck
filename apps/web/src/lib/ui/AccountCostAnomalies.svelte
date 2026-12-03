<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatNumber, t, type Locale } from '$lib/i18n';
  import { formatAlertValue, formatAnomalyThresholds } from '$lib/alert-values';
  import { metricName } from '$lib/ui/measurements';
  import type { CloudflareCostAnomalyReport } from '$lib/server/cloudflare-cost-anomalies';
  import type { loadOciCostAnomalies } from '$lib/server/oci-cost-anomalies';
  import type { OpenRouterAnomalyGroupReport, OpenRouterCostAnomalyReport } from '$lib/server/openrouter-cost-anomalies';

  type OciReport = Awaited<ReturnType<typeof loadOciCostAnomalies>>;
  type Assessment = OciReport['series'][number]['assessment'];
  type Dimension = OciReport['series'][number]['details']['services'];
  type CloudflareZones = CloudflareCostAnomalyReport['series'][number]['zones'];
  type ManualScope = {
    date: string | null;
    latestDate: string;
    invalid: 'scope' | 'date' | null;
    scopeParams: [string,string][];
    historyHref: string | null;
  };

  let {locale,report,choices,selected,cloudflare,openrouter}: {
    locale: Locale;
    report: OciReport | CloudflareCostAnomalyReport | OpenRouterCostAnomalyReport | null;
    choices: readonly {id:string;label:string}[];
    selected?: string;
    cloudflare?: ManualScope;
    openrouter?: ManualScope;
  } = $props();

  let manualScope = $derived(openrouter ?? cloudflare);
  let scopeName = $derived(openrouter ? 'openrouter' : 'cloudflare');
  let titleId = $derived((manualScope ? scopeName : 'oci') + '-cost-anomaly-title');
  let date = $derived(report?.date ?? manualScope?.date);
  let panelState = $derived(manualScope?.invalid === 'scope' ? 'invalid_scope'
    : manualScope?.invalid === 'date' ? 'invalid_date' : report?.state);
  let needsReimport = $derived(report?.provider === 'cloudflare' &&
    report.series.some(series => series.receiptState === 'unverified'));
  let selectedChoice = $derived(choices.some(({id}) => id === selected) ? selected : '');

  const reasonKeys = {
    within_thresholds:'anomaly.normal',
    missing_candidate:'anomaly.missing',
    excluded_adjustment:'anomaly.adjustment',
    insufficient_baseline:'anomaly.insufficient',
    zero_baseline:'anomaly.newSpend',
    thresholds_exceeded:'anomaly.spike',
    consecutive_increases:'anomaly.sustained'
  } as const;
  const detailKinds = [
    ['services','costChanges.services'],['resources','costChanges.resources']
  ] as const;
  const openRouterGroups = [
    ['providers','costChanges.openRouterProviders'],['models','costChanges.openRouterModels']
  ] as const;
  const columnKeys = {
    'costChanges.services': 'costChanges.service',
    'costChanges.resources': 'metric.resource',
    'providerDashboard.billingProducts': 'costChanges.product',
    'costChanges.cloudflareZones': 'costChanges.cloudflareZone',
    'costChanges.openRouterProviders': 'costChanges.openRouterProvider',
    'costChanges.openRouterModels': 'costChanges.openRouterModel'
  } as const;
  const receiptKeys = {
    adjustment: 'anomaly.cloudflareAdjustment',
    missing: 'anomaly.cloudflareMissing',
    unverified: 'anomaly.cloudflareUnverified'
  } as const;
  const openRouterReceiptKeys = {
    adjustment: 'anomaly.adjustment',
    missing: 'anomaly.openRouterMissing',
    unverified: 'anomaly.openRouterUnverified',
    withdrawn: 'anomaly.openRouterWithdrawn'
  } as const;

  function baseline(result: Assessment) {
    const lastDay = new Date(Date.parse(result.baseline.end) - 86_400_000).toISOString().slice(0,10);
    return t(locale,'anomaly.baseline',{
      from:formatCalendarDate(locale,result.baseline.start),to:formatCalendarDate(locale,lastDay),
      count:formatNumber(locale,result.baseline.usableDays)
    });
  }

  function source(result: Assessment, resource?: string) {
    if (!report?.connection) return undefined;
    const query = new URLSearchParams({
      connection:report.connection.id,from:result.baseline.start,to:result.date
    });
    if (resource && resource.length <= 512) query.set('resource',resource);
    if (report.provider === 'cloudflare' || report.provider === 'openrouter') query.set('currency',result.currency);
    return '/dashboards/' + report.provider + '?' + query;
  }

  function amount(value: string | null, currency: string) {
    return value === null ? t(locale,'common.unknown') : formatAlertValue(locale,value,currency,'money');
  }
</script>

{#snippet evidence(result: Assessment)}
  {#if result.evidence.length > 1}
    <ul class="evidence" aria-label={t(locale,manualScope ? 'anomaly.cloudflareEvidenceDates' : 'anomaly.evidence')}>
      {#each result.evidence as reading (reading.date)}
        <li>
          <time datetime={reading.date}>{formatCalendarDate(locale,reading.date)}</time> ·
          {amount(reading.amount,result.currency)}
        </li>
      {/each}
    </ul>
  {/if}
{/snippet}

{#snippet dimension(group: Dimension | CloudflareZones | OpenRouterAnomalyGroupReport | null,
  key: keyof typeof columnKeys, currency: string, openRouterGroup?: (typeof openRouterGroups)[number][0])}
  {@const heading = report?.provider + '-anomaly-' + currency + '-' + key}
  {@const zoneState = group && 'state' in group ? group.state : undefined}
  <section aria-labelledby={heading} class="dimension" data-cloudflare-anomaly-zones={zoneState}
    data-openrouter-anomaly-group={openRouterGroup}>
    <h4 id={heading}>{t(locale,key)}</h4>
    {#if !group}
      <p>{t(locale,'anomaly.openRouterDetailUnavailable')}</p>
    {:else if zoneState && zoneState !== 'ready'}
      <p>{t(locale,zoneState === 'too_many' ? 'anomaly.cloudflareZoneLimit' : 'anomaly.cloudflareZoneUnavailable')}</p>
    {:else if zoneState && !group.present}
      <p>{t(locale,'anomaly.cloudflareZonesUntagged')}</p>
    {:else}
      <p>{t(locale,zoneState ? 'anomaly.cloudflareZoneCoverage' : 'anomaly.ociDetailCoverage',{
        count:formatNumber(locale,group.comparable),total:formatNumber(locale,group.present)
      })}</p>
      {#if group.findings.length}
        {#if group.findings.length < group.anomalous}
          <p>{t(locale,'anomaly.ociMoreFindings',{
            shown:formatNumber(locale,group.findings.length),total:formatNumber(locale,group.anomalous)
          })}</p>
        {/if}
        {#if zoneState && group.findings[0]}
          <p><a href={source(group.findings[0].assessment)}>{t(locale,'anomaly.cloudflareSavedBilling')}</a></p>
        {/if}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
        <div class="table-scroll" role="region" aria-labelledby={heading} tabindex="0">
          <table aria-labelledby={heading}>
            <thead>
              <tr>
                <th scope="col">{t(locale,columnKeys[key])}</th>
                <th scope="col">{t(locale,'common.status')}</th>
                <th scope="col">{t(locale,'anomaly.expected')}</th>
                <th scope="col">{t(locale,openRouterGroup ? 'costChanges.openRouterReportedSpend' : 'anomaly.observed')}</th>
                <th scope="col">{t(locale,'anomaly.ociReportedIncrease')}</th>
              </tr>
            </thead>
            <tbody>
              {#each group.findings as item (item.id)}
                <tr data-cloudflare-anomaly-zone={zoneState ? item.id : undefined}
                  data-cloudflare-anomaly-product={key === 'providerDashboard.billingProducts' ? item.id : undefined}
                  data-openrouter-anomaly-finding={openRouterGroup ? item.id : undefined}>
                  <th scope="row">
                    {#if zoneState}
                      {@const zoneId = item.id.replace(/^zone\//,'')}
                      <bdi>{item.label}</bdi>
                      {#if zoneId !== item.label}
                        <code class="table-secondary">{zoneId}</code>
                      {/if}
                    {:else if cloudflare}
                      {metricName(locale,{providerId:'cloudflare',metricId:item.id})}
                    {:else if openRouterGroup}
                      <bdi>{item.label}</bdi>
                    {:else}
                      <a href={source(item.assessment,item.id)}>{item.label}</a>
                    {/if}
                  </th>
                  <td>
                    {t(locale,reasonKeys[item.assessment.reason])}<span class="table-secondary">{baseline(item.assessment)}</span>
                    {@render evidence(item.assessment)}
                  </td>
                  <td class="numeric-value">{amount(item.assessment.expected,currency)}</td>
                  <td class="numeric-value">{amount(item.assessment.observed,currency)}</td>
                  <td class="numeric-value">{amount(item.assessment.delta,currency)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {:else}
        <p>{t(locale,group.comparable ? 'anomaly.ociNoFindings' : openRouterGroup ? 'anomaly.openRouterDetailNoBaseline'
          : zoneState ? 'anomaly.cloudflareZoneNoBaseline' : cloudflare ? 'anomaly.cloudflareNoDetails' : 'anomaly.ociNoDetails')}</p>
      {/if}
    {/if}
  </section>
{/snippet}

<section class="panel" aria-labelledby={titleId} data-cloudflare-anomaly-state={cloudflare ? panelState : undefined}
  data-openrouter-cost-anomaly={openrouter ? panelState : undefined}>
  <header class="panel-heading">
    <div>
      <h2 id={titleId}>{t(locale,openrouter ? 'anomaly.openRouterTitle' : cloudflare ? 'anomaly.cloudflareTitle' : 'anomaly.ociTitle')}</h2>
      <p>{t(locale,openrouter ? 'anomaly.openRouterDescription'
        : cloudflare ? 'anomaly.cloudflareDescription' : 'anomaly.ociDescription')}</p>
    </div>
    {#if date}<time datetime={date}>{formatCalendarDate(locale,date)} · <span>UTC</span></time>{/if}
  </header>
  {#if manualScope}
    <form method="GET" action={'/costs#' + titleId} class="scope-picker"
      data-cloudflare-anomaly-scope={cloudflare ? '' : undefined}>
      {#each manualScope.scopeParams as entry (entry)}
        {@const [name,value] = entry}
        <input type="hidden" {name} {value} />
      {/each}
      <input type="hidden" name={scopeName + 'Anomaly'} value="1" />
      {#if choices.length}
        <label class="field">
          <span>{t(locale,'common.connection')}</span>
          <select name={scopeName + 'Connection'} value={selectedChoice} required>
            <option value="" disabled>{t(locale,'common.connection')}</option>
            {#each choices as connection (connection.id)}
              <option value={connection.id}>{connection.label} · {connection.id.slice(0,8)}</option>
            {/each}
          </select>
        </label>
      {:else if cloudflare && selected}
        <input type="hidden" name="cloudflareConnection" value={selected} />
      {/if}
      <label class="field">
        <span>{t(locale,'anomaly.cloudflareDate')}</span>
        <input type="date" name={scopeName + 'Date'} value={manualScope.date ?? ''} max={manualScope.latestDate} required />
      </label>
      <button class="button button-secondary" type="submit">{t(locale,'common.apply')}</button>
    </form>
    {#if openrouter}
      <p class="panel-note">
        {t(locale,'anomaly.openRouterEvidenceHelp')}
        {#if report?.provider === 'openrouter'}<a href={report.sourceRef}>{t(locale,'anomaly.openRouterSource')}</a>{/if}
      </p>
    {:else}
      <p class="panel-note">
        {t(locale,'anomaly.cloudflareEvidenceHelp')}
        {#if report?.provider === 'cloudflare'}<a href={report.sourceRef}>{t(locale,'anomaly.cloudflareSource')}</a>{/if}
      </p>
    {/if}
  {:else if choices.length > 1}
    <form method="GET" action="/costs#oci-cost-anomaly-title" class="scope-picker">
      <label class="field">
        <span>{t(locale,'common.connection')}</span>
        <select name="ociConnection" value={selected ?? ''} required>
          <option value="" disabled>{t(locale,'common.connection')}</option>
          {#each choices as connection (connection.id)}<option value={connection.id}>{connection.label}</option>{/each}
        </select>
      </label>
      <button class="button button-secondary" type="submit">{t(locale,'common.apply')}</button>
    </form>
  {/if}
  {#if openrouter}
    {#if openrouter.invalid}
      <p class="panel-empty" role="alert">{t(locale,openrouter.invalid === 'scope'
        ? 'anomaly.openRouterChooseConnection' : 'anomaly.cloudflareInvalidDate')}</p>
    {:else if report?.state === 'no_connection' || report?.state === 'ambiguous_scope'}
      <p class="panel-empty" role="status">
        {t(locale,choices.length ? 'anomaly.openRouterChooseConnection' : 'anomaly.openRouterNoConnection')}
        {#if !choices.length}<a href="/connections/new/openrouter">{t(locale,'connections.add')}</a>{/if}
      </p>
    {/if}
    {#if openrouter.historyHref}
      <p class="panel-note">{t(locale,'costChanges.openRouterHistoryHint')}
        <a href={openrouter.historyHref}>{t(locale,'history.title')}</a>
      </p>
    {/if}
  {:else if cloudflare}
    {#if cloudflare.invalid}
      <p class="panel-empty" role="alert">{t(locale,cloudflare.invalid === 'scope'
        ? 'anomaly.cloudflareInvalidScope' : 'anomaly.cloudflareInvalidDate')}</p>
    {:else if report?.state === 'no_connection'}
      <p class="panel-empty" role="status">
        {t(locale,selected ? 'anomaly.cloudflareInvalidScope' : 'anomaly.cloudflareNoConnection')}
        {#if !choices.length}<a href="/connections/new/cloudflare">{t(locale,'connections.add')}</a>{/if}
      </p>
    {:else if report?.state === 'ambiguous_scope'}
      <p class="panel-empty" role="status">{t(locale,choices.length > 1 && !selected
        ? 'anomaly.cloudflareAmbiguous' : 'anomaly.cloudflareChangedScope')}</p>
    {:else if report?.state === 'too_many'}
      <p class="panel-empty" role="status">{t(locale,'anomaly.cloudflareAccountLimit')}</p>
    {:else if report?.state === 'unavailable'}
      <p class="panel-empty" role="status">{t(locale,'anomaly.cloudflareUnavailable')}</p>
    {/if}
    {#if cloudflare.historyHref}
      <p class="panel-note">{t(locale,needsReimport ? 'anomaly.cloudflareReimport' : 'costChanges.cloudflareHistoryHint')}
        <a href={cloudflare.historyHref}>{t(locale,'history.title')}</a>
      </p>
    {/if}
  {:else if report?.state === 'ambiguous_scope'}
    <p class="panel-empty">{t(locale,choices.length > 1 && !selected ? 'anomaly.ociAmbiguous' : 'anomaly.ociChangedScope')}</p>
  {:else if report?.state === 'too_many'}
    <p class="panel-empty">{t(locale,'anomaly.ociAccountLimit')}</p>
  {:else if report?.state !== 'assessed'}
    <p class="panel-empty">{t(locale,'anomaly.ociUnavailable')}</p>
  {/if}

  {#if report?.state === 'assessed' && report.connection}
    {#each report.series as series (series.assessment.currency)}
      {@const {assessment,details} = series}
      {@const currency = assessment.currency}
      {@const id = report.provider + '-anomaly-' + currency}
      {@const receiptState = 'receiptState' in series ? series.receiptState : undefined}
      <section class="currency" aria-labelledby={id} data-cloudflare-anomaly-currency={cloudflare ? currency : undefined}
        data-cloudflare-anomaly-receipt={cloudflare ? receiptState : undefined}
        data-openrouter-anomaly-currency={openrouter ? currency : undefined}
        data-openrouter-anomaly-receipt={openrouter ? receiptState : undefined}
        data-openrouter-anomaly-reason={openrouter ? assessment.reason : undefined}
        data-openrouter-anomaly-details={openrouter ? details.state : undefined}>
        <h3 id={id}>{currency}</h3>
        <div class="summary">
          <a href={source(assessment)}>{report.connection.label} · {t(locale,cloudflare
            ? 'anomaly.cloudflareDashboard' : 'anomaly.evidence')}</a>
          <span class={['tag',assessment.evidence.length ? 'tag-warning' : 'tag-neutral']}>
            {t(locale,receiptState && receiptState !== 'comparable'
              ? openrouter || receiptState === 'withdrawn' ? openRouterReceiptKeys[receiptState] : receiptKeys[receiptState]
              : reasonKeys[assessment.reason])}
          </span>
        </div>
        {#if 'billingPeriodStart' in series}
          <p>{t(locale,'anomaly.cloudflareDashboardHint')}</p>
          {#if series.billingPeriodStart || series.observedAt}
            <dl class="totals">
              {#if series.billingPeriodStart}
                <div>
                  <dt>{t(locale,'invoiceImport.billingPeriodStart')}</dt>
                  <dd><time datetime={series.billingPeriodStart}>{formatCalendarDate(locale,series.billingPeriodStart)}</time> · <span>UTC</span></dd>
                </div>
              {/if}
              {#if series.observedAt}
                <div>
                  <dt>{t(locale,'metric.observed')}</dt>
                  <dd><time datetime={series.observedAt}>{formatDateTime(locale,'UTC',series.observedAt)}</time> · <span>UTC</span></dd>
                </div>
              {/if}
            </dl>
          {/if}
        {/if}
        {#if openrouter && 'observedAt' in series && series.observedAt}
          <p>{t(locale,'metric.observed')} ·
            <time datetime={series.observedAt}>{formatDateTime(locale,'UTC',series.observedAt)}</time> · <span>UTC</span>
          </p>
        {/if}
        <p>{baseline(assessment)}</p>
        <p>{formatAnomalyThresholds(locale,currency,assessment.thresholds.minimumAbsoluteIncrease,
          assessment.thresholds.minimumRelativeIncreaseBps)}</p>
        <dl class="totals">
          <div><dt>{t(locale,'anomaly.expected')}</dt><dd>{amount(assessment.expected,currency)}</dd></div>
          <div><dt>{t(locale,openrouter ? 'costChanges.openRouterReportedSpend' : 'anomaly.observed')}</dt>
            <dd>{amount(assessment.observed,currency)}</dd></div>
          <div><dt>{t(locale,'metric.delta')}</dt><dd>{amount(assessment.delta,currency)}</dd></div>
        </dl>
        {@render evidence(assessment)}
        {#if 'providers' in details}
          {#if details.state === 'ready'}
            <p>{t(locale,'anomaly.openRouterDetailHelp')}</p>
            {#each openRouterGroups as [kind,key] (kind)}
              {@render dimension(details[kind],key,currency,kind)}
            {/each}
          {:else if details.state === 'unavailable'}
            <p>{t(locale,'anomaly.openRouterDetailUnavailable')}</p>
          {/if}
        {:else if details.state === 'ready'}
          {#if 'products' in details}
            {@render dimension(details.products,'providerDashboard.billingProducts',currency)}
          {:else}
            <p>{t(locale,'anomaly.ociEvidenceHelp')}</p>
            {#each detailKinds as [kind,key] (kind)}
              {@render dimension(details[kind],key,currency)}
            {/each}
          {/if}
        {:else if receiptState !== 'unverified'}
          <p>{t(locale,details.state === 'too_many'
            ? cloudflare ? 'anomaly.cloudflareDetailLimit' : 'anomaly.ociDetailLimit'
            : cloudflare ? 'anomaly.cloudflareNoDetails' : 'anomaly.ociNoDetails')}</p>
        {/if}
        {#if 'zones' in series}
          {@render dimension(series.zones,'costChanges.cloudflareZones',currency)}
        {/if}
      </section>
    {/each}
  {/if}
</section>

<style>
  .scope-picker,.summary,.totals { display:flex; flex-wrap:wrap; align-items:baseline; gap:.5rem 1rem; }
  .scope-picker { padding: .8rem 1rem; align-items:end; }
  .scope-picker label { max-inline-size:100%; }
  .currency,.dimension { padding:.75rem 1rem; border-block-start:1px solid var(--border); }
  .currency p,.dimension p { margin-block:.4rem; color:var(--text-muted); }
  .totals dt { color:var(--text-muted); }
  .totals dd { margin:0; font-variant-numeric:tabular-nums; }
  .evidence { display:flex; flex-wrap:wrap; gap:.35rem .75rem; list-style:none; padding:0; color:var(--text-muted); }
  .table-scroll { margin-inline:-1rem; }
  [data-cloudflare-anomaly-zone] th,[data-openrouter-anomaly-finding] th { overflow-wrap:anywhere; }
</style>
