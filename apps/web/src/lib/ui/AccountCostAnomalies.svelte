<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatNumber, t, type Locale, type PlainMessageKey } from '$lib/i18n';
  import { formatAlertValue, formatAnomalyThresholds } from '$lib/alert-values';
  import { metricName } from '$lib/ui/measurements';
  import type { AimlapiCostAnomalyReport } from '$lib/server/aimlapi-cost-anomalies';
  import type { CloudflareCostAnomalyReport } from '$lib/server/cloudflare-cost-anomalies';
  import type { GitHubPersonalCostAnomalyReport } from '$lib/server/github-personal-cost-anomalies';
  import type { MoonshotCostAnomalyReport } from '$lib/server/moonshot-cost-anomalies';
  import type { loadOciCostAnomalies } from '$lib/server/oci-cost-anomalies';
  import type { OpenRouterAnomalyGroupReport, OpenRouterCostAnomalyReport } from '$lib/server/openrouter-cost-anomalies';
  import type { VercelCostAnomalyReport, VercelProductAnomalyReview } from '$lib/server/vercel-cost-anomalies';
  import { vercelProductSku } from '$lib/vercel-product-id';
  import MetricTimeSeries from './MetricTimeSeries.svelte';

  type OciReport = Awaited<ReturnType<typeof loadOciCostAnomalies>>;
  type Assessment = OciReport['series'][number]['assessment'];
  type Dimension = OciReport['series'][number]['details']['services'];
  type AimlapiModels = AimlapiCostAnomalyReport['series'][number]['modelAnomalies'];
  type CloudflareZones = CloudflareCostAnomalyReport['series'][number]['zones'];
  type GitHubProducts = NonNullable<GitHubPersonalCostAnomalyReport['series'][number]['details']['products']>;
  type MoonshotProducts = MoonshotCostAnomalyReport['series'][number]['products'];
  type ReceiptIssue = Exclude<
    AimlapiCostAnomalyReport['series'][number]['receiptState'] | CloudflareCostAnomalyReport['series'][number]['receiptState'] |
    GitHubPersonalCostAnomalyReport['series'][number]['receiptState'] |
    MoonshotCostAnomalyReport['series'][number]['receiptState'] |
    OpenRouterCostAnomalyReport['series'][number]['receiptState'] |
    VercelCostAnomalyReport['series'][number]['receiptState'], 'comparable'>;
  type ManualScope = {
    date: string | null;
    latestDate: string;
    invalid: 'scope' | 'date' | null;
    scopeParams: [string,string][];
    historyHref: string | null;
  };

  let {locale,timeZone = 'UTC',report,choices,selected,cloudflare,openrouter,moonshot,github,vercel,aimlapi}: {
    locale: Locale;
    timeZone?: string;
    report: OciReport | CloudflareCostAnomalyReport | OpenRouterCostAnomalyReport | MoonshotCostAnomalyReport |
      GitHubPersonalCostAnomalyReport | VercelCostAnomalyReport | AimlapiCostAnomalyReport | null;
    choices: readonly {id:string;label:string}[];
    selected?: string;
    cloudflare?: ManualScope;
    openrouter?: ManualScope;
    moonshot?: ManualScope;
    github?: Omit<ManualScope,'historyHref'>;
    vercel?: ManualScope;
    aimlapi?: ManualScope & {earliestDate:string};
  } = $props();

  let manualScope = $derived(aimlapi ?? vercel ?? github ?? moonshot ?? openrouter ?? cloudflare);
  let scopeName = $derived(aimlapi ? 'aimlapi' : vercel ? 'vercel' : github ? 'github' : moonshot ? 'moonshot'
    : openrouter ? 'openrouter' : 'cloudflare');
  let dateKey: PlainMessageKey = $derived(aimlapi ? 'anomaly.aimlapiDate' : vercel ? 'anomaly.vercelDate'
    : github ? 'anomaly.githubDate' : moonshot ? 'anomaly.moonshotDate' : 'anomaly.cloudflareDate');
  let reportedAmountKey: PlainMessageKey = $derived(github ? 'anomaly.githubReportedAmount' : moonshot ? 'anomaly.moonshotReportedUsage'
    : openrouter ? 'costChanges.openRouterReportedSpend' : 'anomaly.observed');
  let titleId = $derived((manualScope ? scopeName : 'oci') + '-cost-anomaly-title');
  let date = $derived(report?.date ?? manualScope?.date);
  let reportingTimeZone = $derived(report?.provider === 'moonshot' || report?.provider === 'vercel' ? report.reportingTimeZone
    : vercel ? 'America/Los_Angeles' : moonshot ? 'Asia/Shanghai' : 'UTC');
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
    'anomaly.githubProducts': 'costChanges.product',
    'anomaly.moonshotProducts': 'costChanges.product',
    'anomaly.vercelProducts': 'costChanges.product',
    'costChanges.cloudflareZones': 'costChanges.cloudflareZone',
    'costChanges.openRouterProviders': 'costChanges.openRouterProvider',
    'costChanges.openRouterModels': 'costChanges.openRouterModel'
  } as const;
  const receiptKeys: Record<typeof scopeName,Partial<Record<ReceiptIssue,PlainMessageKey>>> = {
    aimlapi: {
      missing: 'anomaly.aimlapiMissing',
      unverified: 'anomaly.aimlapiUnverified'
    },
    cloudflare: {
      adjustment: 'anomaly.cloudflareAdjustment',
      missing: 'anomaly.cloudflareMissing',
      unverified: 'anomaly.cloudflareUnverified'
    },
    openrouter: {
      adjustment: 'anomaly.adjustment',
      missing: 'anomaly.openRouterMissing',
      unverified: 'anomaly.openRouterUnverified',
      withdrawn: 'anomaly.openRouterWithdrawn'
    },
    moonshot: {
      missing: 'anomaly.moonshotMissing',
      withdrawn: 'anomaly.moonshotWithdrawn',
      conflicting: 'anomaly.moonshotConflicting'
    },
    github: {
      adjustment: 'anomaly.githubAdjustment',
      missing: 'anomaly.githubMissing',
      empty: 'anomaly.githubEmpty',
      partial: 'anomaly.githubPartial',
      conflicting: 'anomaly.githubConflicting',
      unverified: 'anomaly.githubUnverified'
    },
    vercel: {
      adjustment: 'anomaly.vercelAdjustment',
      non_usage: 'anomaly.vercelNonUsage',
      unclassified: 'anomaly.vercelUnclassified',
      missing: 'anomaly.vercelMissing'
    }
  };

  function receiptLabel(reason: Assessment['reason'], receipt: ReceiptIssue | 'comparable' | undefined) {
    return (receipt && receipt !== 'comparable' ? receiptKeys[scopeName][receipt] : undefined) ?? reasonKeys[reason];
  }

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
      connection:report.connection.id,from:report.provider === 'vercel' ? result.date : result.baseline.start,to:result.date
    });
    if (report.provider === 'vercel' || report.provider === 'aimlapi') query.set('section','billing');
    if (resource && resource.length <= 512) query.set('resource',resource);
    if (report.provider === 'cloudflare' || report.provider === 'openrouter' || report.provider === 'aimlapi') {
      query.set('currency',result.currency);
    }
    return '/dashboards/' + report.provider + '?' + query;
  }

  function amount(value: string | null, currency: string) {
    return value === null ? t(locale,'common.unknown') : formatAlertValue(locale,value,currency,'money');
  }
</script>

{#snippet evidence(result: Assessment, showSingle?: boolean)}
  {#if result.evidence.length > (showSingle ? 0 : 1)}
    <ul class="evidence" aria-label={t(locale,vercel ? 'anomaly.vercelReadings' : github ? 'anomaly.githubReadings'
      : manualScope ? 'anomaly.cloudflareEvidenceDates' : 'anomaly.evidence')}>
      {#each result.evidence as reading (reading.date)}
        <li>
          <time datetime={reading.date}>{formatCalendarDate(locale,reading.date)}</time> ·
          {amount(reading.amount,result.currency)}
        </li>
      {/each}
    </ul>
  {/if}
{/snippet}

{#snippet dimension(group: Dimension | CloudflareZones | OpenRouterAnomalyGroupReport | GitHubProducts |
  AimlapiModels | MoonshotProducts | VercelProductAnomalyReview | null,
  key: keyof typeof columnKeys, currency: string, scope?: (typeof openRouterGroups)[number][0] | 'aimlapi')}
  {@const heading = report?.provider + '-anomaly-' + currency + '-' + key}
  {@const moonshotProducts = group && 'sourceRef' in group ? group : undefined}
  {@const vercelProducts = key === 'anomaly.vercelProducts' && group && 'usableDays' in group ? group : undefined}
  {@const detailState = group && 'state' in group ? group.state : undefined}
  {@const modelState = scope === 'aimlapi' ? detailState : undefined}
  {@const zoneState = scope === 'aimlapi' || moonshotProducts || vercelProducts ? undefined : detailState}
  {@const openRouterGroup = scope === 'aimlapi' ? undefined : scope}
  <section aria-labelledby={heading} class="dimension" data-cloudflare-anomaly-zones={zoneState}
    data-openrouter-anomaly-group={openRouterGroup} data-aimlapi-model-anomalies={modelState}
    data-moonshot-product-anomalies={moonshotProducts?.state} data-vercel-product-anomaly-review={vercelProducts?.state}>
    <h4 id={heading}>{t(locale,key)}</h4>
    {#if moonshotProducts}
      <p><a href={moonshotProducts.sourceRef} data-moonshot-product-anomaly-source>{t(locale,'costChanges.moonshotProductSource')}</a></p>
    {/if}
    {#if vercelProducts?.state === 'assessed'}
      <p>{t(locale,'anomaly.vercelProductCoverage',{
        count:formatNumber(locale,vercelProducts.comparable),total:formatNumber(locale,vercelProducts.present),
        anomalous:formatNumber(locale,vercelProducts.anomalous),days:formatNumber(locale,vercelProducts.usableDays)
      })}</p>
    {/if}
    {#if !group}
      <p>{t(locale,github ? 'costChanges.githubProductsUnavailable' : 'anomaly.openRouterDetailUnavailable')}</p>
    {:else if vercelProducts && vercelProducts.state !== 'assessed'}
      <p role="status">{t(locale,vercelProducts.state === 'too_many'
        ? 'anomaly.vercelProductLimit' : 'anomaly.vercelProductUnavailable')}</p>
    {:else if 'state' in group && group.state !== 'ready' && group.state !== 'assessed'}
      {@const limit = group.state === 'too_many'}
      <p role={modelState || moonshotProducts ? 'status' : undefined}>{t(locale,moonshotProducts
        ? limit ? 'anomaly.moonshotProductLimit' : 'anomaly.moonshotProductUnavailable'
        : modelState ? limit ? 'anomaly.aimlapiModelLimit' : 'anomaly.aimlapiModelUnavailable'
          : limit ? 'anomaly.cloudflareZoneLimit' : 'anomaly.cloudflareZoneUnavailable')}</p>
    {:else if moonshotProducts && !moonshotProducts.present}
      <p>{t(locale,'anomaly.moonshotProductZero')}</p>
    {:else if (zoneState || modelState) && !group.present}
      <p>{t(locale,modelState ? 'anomaly.aimlapiModelEmpty' : 'anomaly.cloudflareZonesUntagged')}</p>
    {:else}
      {#if modelState}<p>{t(locale,'anomaly.aimlapiModelHelp')}</p>{/if}
      {#if moonshotProducts}
        <p>{t(locale,'anomaly.moonshotProductCoverage',{
          count:formatNumber(locale,moonshotProducts.comparable),total:formatNumber(locale,moonshotProducts.present),
          days:formatNumber(locale,moonshotProducts.usableDays)
        })}</p>
      {:else if !vercelProducts}
        <p>{t(locale,zoneState ? 'anomaly.cloudflareZoneCoverage' : 'anomaly.ociDetailCoverage',{
          count:formatNumber(locale,group.comparable),total:formatNumber(locale,group.present)
        })}</p>
      {/if}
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
                <th scope="col">{t(locale,reportedAmountKey)}</th>
                <th scope="col">{t(locale,vercelProducts ? 'metric.delta' : 'anomaly.ociReportedIncrease')}</th>
              </tr>
            </thead>
            <tbody>
              {#each group.findings as item (item.id)}
                <tr data-cloudflare-anomaly-zone={zoneState ? item.id : undefined}
                  data-cloudflare-anomaly-product={key === 'providerDashboard.billingProducts' ? item.id : undefined}
                  data-openrouter-anomaly-finding={openRouterGroup ? item.id : undefined}
                  data-aimlapi-model-anomaly-finding={modelState ? item.id : undefined}
                  data-github-anomaly-product={github ? item.id : undefined}
                  data-moonshot-anomaly-product={moonshotProducts ? item.id : undefined}
                  data-vercel-product-anomaly={vercelProducts ? item.id : undefined}>
                  <th scope="row">
                    {#if zoneState || vercelProducts}
                      {@const sourceId = zoneState ? item.id.replace(/^zone\//,'') : vercelProductSku(item.id)}
                      <bdi>{item.label}</bdi>
                      {#if sourceId !== item.label}
                        <code class="table-secondary">{sourceId}</code>
                      {/if}
                    {:else if cloudflare}
                      {metricName(locale,{providerId:'cloudflare',metricId:item.id})}
                    {:else if openRouterGroup || github || modelState || moonshotProducts}
                      <bdi>{item.label}</bdi>
                    {:else}
                      <a href={source(item.assessment,item.id)}>{item.label}</a>
                    {/if}
                  </th>
                  <td>
                    {t(locale,reasonKeys[item.assessment.reason])}<span class="table-secondary">{baseline(item.assessment)}</span>
                    {@render evidence(item.assessment,Boolean(modelState || vercelProducts))}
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
        <p>{t(locale,group.comparable ? 'anomaly.ociNoFindings' : modelState ? 'anomaly.aimlapiModelNoBaseline'
          : moonshotProducts || vercelProducts ? 'anomaly.insufficient' : openRouterGroup || github ? 'anomaly.openRouterDetailNoBaseline'
            : zoneState ? 'anomaly.cloudflareZoneNoBaseline' : cloudflare ? 'anomaly.cloudflareNoDetails' : 'anomaly.ociNoDetails')}</p>
      {/if}
    {/if}
  </section>
{/snippet}

<section class="panel" aria-labelledby={titleId} data-cloudflare-anomaly-state={cloudflare ? panelState : undefined}
  data-aimlapi-anomaly-state={aimlapi ? panelState : undefined}
  data-openrouter-cost-anomaly={openrouter ? panelState : undefined}
  data-moonshot-cost-anomaly={moonshot ? panelState : undefined}
  data-github-cost-anomaly={github ? panelState : undefined}
  data-vercel-anomaly-state={vercel ? panelState : undefined}>
  <header class="panel-heading">
    <div>
      <h2 id={titleId}>{t(locale,aimlapi ? 'anomaly.aimlapiTitle' : vercel ? 'anomaly.vercelTitle' : github ? 'anomaly.githubTitle' : moonshot ? 'anomaly.moonshotTitle'
        : openrouter ? 'anomaly.openRouterTitle' : cloudflare ? 'anomaly.cloudflareTitle' : 'anomaly.ociTitle')}</h2>
      <p>{t(locale,aimlapi ? 'anomaly.aimlapiDescription' : vercel ? 'anomaly.vercelDescription'
        : github ? 'anomaly.githubDescription' : moonshot ? 'anomaly.moonshotDescription' : openrouter ? 'anomaly.openRouterDescription'
        : cloudflare ? 'anomaly.cloudflareDescription' : 'anomaly.ociDescription')}</p>
    </div>
    {#if date}<time datetime={date}>{formatCalendarDate(locale,date)} · <span>{reportingTimeZone}</span></time>{/if}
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
          <select name={aimlapi ? 'aimlapiAnomalyConnection' : scopeName + 'Connection'} value={selectedChoice} required>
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
        <span>{t(locale,dateKey)}</span>
        <input type="date" name={aimlapi ? 'aimlapiAnomalyDate' : scopeName + 'Date'} value={manualScope.date ?? ''}
          min={aimlapi?.earliestDate} max={manualScope.latestDate} required />
      </label>
      <button class="button button-secondary" type="submit">{t(locale,'common.apply')}</button>
    </form>
    {#if aimlapi}
      <p class="panel-note">
        {t(locale,'anomaly.aimlapiEvidenceHelp')}
        {#if report?.provider === 'aimlapi' && report.connection}
          <a href={report.sourceRef}>{t(locale,'common.docs')}</a>
        {/if}
      </p>
    {:else if vercel}
      <p class="panel-note">
        {t(locale,'anomaly.vercelEvidenceHelp')}
        {#if report?.provider === 'vercel' && report.connection}
          <a href={report.sourceRef}>{t(locale,'anomaly.vercelSource')}</a>
        {/if}
      </p>
    {:else if github}
      <p class="panel-note">
        {t(locale,'anomaly.githubEvidenceHelp')}
        {#if report?.provider === 'github' && report.connection}
          <a href={report.sourceRef}>{t(locale,'anomaly.githubSource')}</a>
        {/if}
      </p>
    {:else if moonshot}
      <p class="panel-note">
        {t(locale,'anomaly.moonshotEvidenceHelp')}
        {#if report?.provider === 'moonshot' && report.sourceRef}
          <a href={report.sourceRef}>{t(locale,'anomaly.moonshotSource')}</a>
        {/if}
      </p>
    {:else if openrouter}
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
  {#if aimlapi}
    {#if aimlapi.invalid}
      <p class="panel-empty" role="alert">{t(locale,aimlapi.invalid === 'scope'
        ? 'anomaly.aimlapiChooseConnection' : 'anomaly.aimlapiInvalidDate')}</p>
    {:else if report?.state === 'no_connection' || report?.state === 'ambiguous_scope'}
      <p class="panel-empty" role="status">
        {t(locale,choices.length ? 'anomaly.aimlapiChooseConnection' : 'anomaly.aimlapiNoConnection')}
      </p>
    {/if}
    {#if aimlapi.historyHref}
      <p class="panel-note">{t(locale,'anomaly.aimlapiHistoryHint')}
        <a href={aimlapi.historyHref} data-aimlapi-anomaly-history>{t(locale,'history.title')}</a>
      </p>
    {/if}
  {:else if vercel}
    {#if vercel.invalid}
      <p class="panel-empty" role="alert">{t(locale,vercel.invalid === 'scope'
        ? 'anomaly.vercelChooseConnection' : 'anomaly.vercelInvalidDate')}</p>
    {:else if report?.state === 'no_connection'}
      <p class="panel-empty" role="status">{t(locale,choices.length
        ? 'anomaly.vercelChooseConnection' : 'anomaly.vercelNoConnection')}</p>
    {:else if report?.state === 'ambiguous_scope'}
      <p class="panel-empty" role="status">{t(locale,selected
        ? 'anomaly.vercelChangedScope' : 'anomaly.vercelChooseConnection')}</p>
    {:else if report?.state === 'too_many'}
      <p class="panel-empty" role="status">{t(locale,'anomaly.vercelAccountLimit')}</p>
    {/if}
    {#if vercel.historyHref}
      <p class="panel-note">{t(locale,'anomaly.vercelHistoryHint')}
        <a href={vercel.historyHref} data-vercel-anomaly-history>{t(locale,'history.title')}</a>
      </p>
    {/if}
  {:else if github}
    {#if github.invalid}
      <p class="panel-empty" role="alert">{t(locale,github.invalid === 'scope'
        ? 'anomaly.githubChooseConnection' : 'anomaly.cloudflareInvalidDate')}</p>
    {:else if report?.state === 'no_connection'}
      <p class="panel-empty" role="status">
        {t(locale,choices.length ? 'anomaly.githubChooseConnection' : 'anomaly.githubNoConnection')}
        {#if !choices.length}<a href="/connections/new/github">{t(locale,'connections.add')}</a>{/if}
      </p>
    {:else if report?.state === 'ambiguous_scope'}
      <p class="panel-empty" role="status">{t(locale,selected
        ? 'anomaly.githubChangedScope' : 'anomaly.githubChooseConnection')}</p>
    {:else if report?.state === 'too_many'}
      <p class="panel-empty" role="status">{t(locale,'anomaly.githubAccountLimit')}</p>
    {/if}
  {:else if moonshot}
    {#if moonshot.invalid}
      <p class="panel-empty" role="alert">{t(locale,moonshot.invalid === 'scope'
        ? 'anomaly.moonshotChooseConnection' : 'anomaly.moonshotInvalidDate')}</p>
    {:else if report?.state === 'no_connection'}
      <p class="panel-empty" role="status">
        {t(locale,choices.length ? 'anomaly.moonshotChooseConnection' : 'anomaly.moonshotNoConnection')}
        {#if !choices.length}<a href="/connections/new/moonshot">{t(locale,'connections.add')}</a>{/if}
      </p>
    {:else if report?.state === 'ambiguous_scope'}
      <p class="panel-empty" role="status">{t(locale,selected
        ? 'anomaly.moonshotChangedScope' : 'anomaly.moonshotChooseConnection')}</p>
    {:else if report?.state === 'too_many'}
      <p class="panel-empty" role="status">{t(locale,'anomaly.moonshotAccountLimit')}</p>
    {:else if report?.state === 'unavailable'}
      <p class="panel-empty" role="status">{t(locale,'anomaly.moonshotUnavailable')}</p>
    {/if}
    {#if moonshot.historyHref}
      <p class="panel-note">{t(locale,'anomaly.moonshotHistoryHint')}
        <a href={moonshot.historyHref}>{t(locale,'history.title')}</a>
      </p>
    {/if}
  {:else if openrouter}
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
      {@const {assessment} = series}
      {@const currency = assessment.currency}
      {@const id = report.provider + '-anomaly-' + currency}
      {@const receiptState = 'receiptState' in series ? series.receiptState : undefined}
      <section class="currency" aria-labelledby={id} data-cloudflare-anomaly-currency={cloudflare ? currency : undefined}
        data-aimlapi-anomaly-currency={aimlapi ? currency : undefined}
        data-aimlapi-anomaly-receipt={aimlapi ? receiptState : undefined}
        data-aimlapi-anomaly-reason={aimlapi ? assessment.reason : undefined}
        data-cloudflare-anomaly-receipt={cloudflare ? receiptState : undefined}
        data-openrouter-anomaly-currency={openrouter ? currency : undefined}
        data-openrouter-anomaly-receipt={openrouter ? receiptState : undefined}
        data-openrouter-anomaly-reason={openrouter ? assessment.reason : undefined}
        data-openrouter-anomaly-details={openrouter && 'details' in series ? series.details.state : undefined}
        data-moonshot-anomaly-currency={moonshot ? currency : undefined}
        data-moonshot-anomaly-receipt={moonshot ? receiptState : undefined}
        data-moonshot-anomaly-reason={moonshot ? assessment.reason : undefined}
        data-github-anomaly-currency={github ? currency : undefined}
        data-github-anomaly-receipt={github ? receiptState : undefined}
        data-github-anomaly-reason={github ? assessment.reason : undefined}
        data-github-anomaly-details={github && 'details' in series ? series.details.state : undefined}
        data-vercel-anomaly-currency={vercel ? currency : undefined}
        data-vercel-anomaly-receipt={vercel ? receiptState : undefined}
        data-vercel-anomaly-reason={vercel ? assessment.reason : undefined}>
        <h3 id={id}>{currency}</h3>
        <div class="summary">
          {#if aimlapi}
            <bdi>{report.connection.label}</bdi>
            <a href={source(assessment)} data-aimlapi-anomaly-source>{t(locale,'anomaly.aimlapiDashboard')}</a>
          {:else if vercel}
            <bdi>{report.connection.label}</bdi>
            <a href={source(assessment)} data-vercel-anomaly-source>{t(locale,'anomaly.vercelDashboard')}</a>
          {:else if moonshot || github}
            <bdi>{report.connection.label}</bdi>
          {:else}
            <a href={source(assessment)}>{report.connection.label} · {t(locale,cloudflare
              ? 'anomaly.cloudflareDashboard' : 'anomaly.evidence')}</a>
          {/if}
          <span class={['tag',assessment.evidence.length ? 'tag-warning' : 'tag-neutral']}>
            {t(locale,receiptLabel(assessment.reason,receiptState))}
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
        {#if (openrouter || moonshot || github || vercel || aimlapi) && 'observedAt' in series && series.observedAt}
          {@const observationTimeZone = github ? timeZone : reportingTimeZone}
          <p>{t(locale,'metric.observed')} ·
            <time datetime={series.observedAt}>{formatDateTime(locale,observationTimeZone,series.observedAt)}</time> ·
            <span>{observationTimeZone}</span>
          </p>
        {/if}
        <p>{baseline(assessment)}</p>
        <p>{formatAnomalyThresholds(locale,currency,assessment.thresholds.minimumAbsoluteIncrease,
          assessment.thresholds.minimumRelativeIncreaseBps)}</p>
        <dl class="totals">
          <div>
            <dt>{t(locale,'anomaly.expected')}</dt>
            <dd data-aimlapi-anomaly-expected={aimlapi ? assessment.expected ?? undefined : undefined}>
              {amount(assessment.expected,currency)}
            </dd>
          </div>
          {#if 'reportedAmount' in series}
            <div><dt>{metricName(locale,{providerId:'vercel',metricId:'vercel.daily_billed_cost'})}</dt>
              <dd>{amount(series.reportedAmount,currency)}</dd></div>
          {:else}
            <div><dt>{aimlapi ? metricName(locale,{providerId:'aimlapi',metricId:'aimlapi.daily_reported_model_cost'})
              : t(locale,reportedAmountKey)}</dt>
              <dd data-aimlapi-anomaly-observed={aimlapi ? assessment.observed ?? undefined : undefined}>
                {amount(assessment.observed,currency)}
              </dd>
            </div>
          {/if}
          <div>
            <dt>{t(locale,'metric.delta')}</dt>
            <dd data-aimlapi-anomaly-delta={aimlapi ? assessment.delta ?? undefined : undefined}>
              {amount(assessment.delta,currency)}
            </dd>
          </div>
        </dl>
        {@render evidence(assessment)}
        {#if 'readings' in series && series.readings.length}
          {@const chartLabel = [t(locale,vercel ? 'anomaly.vercelReadings' : github ? 'anomaly.githubReadings' : 'anomaly.moonshotReadings'),
            currency,reportingTimeZone].join(' · ')}
          <div data-moonshot-anomaly-readings={moonshot ? '' : undefined}
            data-github-anomaly-readings={github ? '' : undefined}
            data-vercel-anomaly-readings={vercel ? '' : undefined}>
            <MetricTimeSeries {locale} timeZone={reportingTimeZone} label={chartLabel} disclosureLabel={chartLabel}
              dateLabel={t(locale,dateKey)} mode="bar" grain="daily"
              samples={series.readings.map(({date,amount}) => ({at:date + 'T00:00:00.000Z',calendarDate:true,value:amount}))}
              formatValue={(value) => amount(value,currency)}
              formatAxisValue={(value) => formatNumber(locale,value,{style:'currency',currency,currencyDisplay:'code',maximumSignificantDigits:3})} />
          </div>
        {/if}
        {#if 'details' in series}
          {@const {details} = series}
          {#if 'providers' in details}
            {#if details.state === 'ready'}
              <p>{t(locale,'anomaly.openRouterDetailHelp')}</p>
              {#each openRouterGroups as [kind,key] (kind)}
                {@render dimension(details[kind],key,currency,kind)}
              {/each}
            {:else if details.state === 'unavailable'}
              <p>{t(locale,'anomaly.openRouterDetailUnavailable')}</p>
            {/if}
          {:else if github && 'products' in details}
            {#if details.state === 'ready'}
              {@render dimension(details.products,'anomaly.githubProducts',currency)}
            {:else if details.state === 'unavailable'}
              <p>{t(locale,'costChanges.githubProductsUnavailable')}</p>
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
          {:else if receiptState !== 'unverified' && details.state !== 'not_applicable'}
            <p>{t(locale,details.state === 'too_many'
              ? cloudflare ? 'anomaly.cloudflareDetailLimit' : 'anomaly.ociDetailLimit'
              : cloudflare ? 'anomaly.cloudflareNoDetails' : 'anomaly.ociNoDetails')}</p>
          {/if}
        {/if}
        {#if 'zones' in series}
          {@render dimension(series.zones,'costChanges.cloudflareZones',currency)}
        {/if}
        {#if moonshot && 'products' in series}
          {@render dimension(series.products,'anomaly.moonshotProducts',currency)}
        {/if}
        {#if vercel && 'products' in series}
          {@render dimension(series.products,'anomaly.vercelProducts',currency)}
        {/if}
        {#if aimlapi && 'modelAnomalies' in series}
          {@render dimension(series.modelAnomalies,'costChanges.openRouterModels',currency,'aimlapi')}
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
  [data-aimlapi-anomaly-currency] { overflow-wrap:anywhere; }
  [data-cloudflare-anomaly-zone] th,[data-openrouter-anomaly-finding] th,
  [data-github-anomaly-product] th,[data-moonshot-anomaly-product] th,
  [data-vercel-product-anomaly] th { overflow-wrap:anywhere; }
</style>
