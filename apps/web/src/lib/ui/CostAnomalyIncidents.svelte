<script lang="ts">
  import { formatCalendarDate, formatNumber, t, type Locale } from '$lib/i18n';
  import { formatAlertValue, formatAnomalyThresholds } from '$lib/alert-values';
  import { aimlapiAnomalyEvidenceHref, githubAnomalyEvidenceHref, moonshotAnomalyEvidenceHref, openAIAnomalyEvidenceHref, openRouterAnomalyEvidenceHref,
    vercelAnomalyEvidenceHref } from '$lib/cost-anomaly-links';
  import { providerText } from '$lib/providers';
  import type { CostAnomalyIncident } from '$lib/server/cost-anomaly-incidents';

  let { locale, incidents, currentPage, previousHref, nextHref, acknowledgeAction }: {
    locale: Locale;
    incidents: readonly CostAnomalyIncident[];
    currentPage: number;
    previousHref?: string;
    nextHref?: string;
    acknowledgeAction: string;
  } = $props();

  const kindKeys = {
    new_spend:'anomaly.newSpend', spike:'anomaly.spike', sustained_increase:'anomaly.sustained'
  } as const;
  const scopeKeys = {
    account:'metric.account', service:'costChanges.service', resource:'metric.resource'
  } as const;
  const moonshotReportingTimeZone = 'Asia/Shanghai';

  function incidentScopeKey(incident: CostAnomalyIncident) {
    if (incident.provider === 'openrouter' && incident.scopeKind !== 'account') {
      return incident.scopeKind === 'service' ? 'costChanges.openRouterProvider' : 'costChanges.openRouterModel';
    }
    if (incident.provider === 'cloudflare' && incident.scopeKind === 'resource') return 'costChanges.cloudflareZone';
    if ((incident.provider === 'github' || incident.provider === 'moonshot' || incident.provider === 'vercel') && incident.scopeKind === 'service') return 'costChanges.product';
    return scopeKeys[incident.scopeKind];
  }

  function evidenceLink(incident: CostAnomalyIncident) {
    if (incident.provider === 'aimlapi') return aimlapiAnomalyEvidenceHref(incident.connectionId, incident.openedDay);
    if (incident.provider === 'openrouter') return openRouterAnomalyEvidenceHref(incident.connectionId, incident.openedDay);
    if (incident.provider === 'moonshot') return moonshotAnomalyEvidenceHref(incident.connectionId, incident.openedDay,
      incident.scopeKind === 'service' ? incident.resourceId ?? undefined : undefined);
    if (incident.provider === 'github') return githubAnomalyEvidenceHref(incident.connectionId, incident.openedDay,
      incident.scopeKind === 'service' ? incident.resourceId ?? undefined : undefined);
    if (incident.provider === 'openai') return openAIAnomalyEvidenceHref(incident.connectionId, incident.openedDay);
    if (incident.provider === 'vercel') return vercelAnomalyEvidenceHref(incident.connectionId,incident.openedDay,
      incident.scopeKind === 'service' ? incident.resourceId ?? undefined : undefined);
    if (incident.provider === 'cloudflare') {
      const query = new URLSearchParams({
        cloudflareAnomaly: '1', cloudflareConnection: incident.connectionId, cloudflareDate: incident.openedDay
      });
      return '/costs?' + query + '#cloudflare-cost-anomaly-title';
    }
    const query = new URLSearchParams({
      connection:incident.connectionId,from:incident.baselineStart,to:incident.resolvedDay ?? incident.lastAnomalyDay
    });
    const resource = incident.resourceId;
    if (incident.provider === 'oci' && incident.scopeKind !== 'account' && resource) {
      if (resource.length <= 512) query.set('resource',resource);
      else query.set('dimensionIncident',incident.id);
    }
    return '/dashboards/' + incident.provider + '?' + query;
  }
</script>

<section class="panel" aria-labelledby="anomaly-incidents-title">
  <header class="panel-heading">
    <h2 id="anomaly-incidents-title" tabindex="-1">{t(locale,'anomaly.incidents')}</h2>
  </header>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
  <div class="table-scroll" role="region" aria-labelledby="anomaly-incidents-title" tabindex="0">
    <table>
      <thead>
        <tr>
          <th scope="col">{t(locale,'common.connection')}</th>
          <th scope="col">{t(locale,'alerts.detected')}</th>
          <th scope="col">{t(locale,'anomaly.expected')}</th>
          <th scope="col">{t(locale,'anomaly.observed')}</th>
          <th scope="col">{t(locale,'metric.delta')}</th>
          <th scope="col">{t(locale,'common.status')}</th>
          <th scope="col">{t(locale,'common.actions')}</th>
        </tr>
      </thead>
      <tbody>
        {#each incidents as incident (incident.id)}
          {@const date = incident.openedDay}
          {@const scopeLabelId = 'cost-anomaly-scope-' + incident.id}
          {@const resourceLabel = incident.resourceLabel ?? incident.resourceId}
          {@const openrouterGroup = incident.provider === 'openrouter' && incident.scopeKind !== 'account'}
          {@const reportingTimeZone = incident.provider === 'moonshot' ? moonshotReportingTimeZone
            : incident.provider === 'vercel' ? 'America/Los_Angeles'
            : incident.provider === 'github' || incident.provider === 'openai' || incident.provider === 'aimlapi' || openrouterGroup ? 'UTC' : null}
          <tr id={'cost-anomaly-' + incident.id}>
            <td>
              <a href={evidenceLink(incident)} aria-describedby={scopeLabelId}
                data-aimlapi-incident-evidence={incident.provider === 'aimlapi' ? '' : undefined}
                data-sveltekit-preload-data={incident.provider === 'openrouter' || reportingTimeZone ? 'false' : undefined}>{incident.connectionLabel}</a>
              <span class="table-secondary">{providerText(locale,incident.provider,'name')}</span>
              <span class="table-secondary" id={scopeLabelId}>
                {t(locale,incidentScopeKey(incident))}{#if resourceLabel}{' · ' + resourceLabel}{/if}
              </span>
            </td>
            <td>
              {t(locale,kindKeys[incident.kind])}
              <span class="table-secondary">
                <time datetime={date}>{formatCalendarDate(locale,date)}</time>{#if reportingTimeZone} · {reportingTimeZone}{/if}
              </span>
              {#if incident.minimumAbsoluteIncrease !== null && incident.minimumRelativeIncreaseBps !== null}
                <span class="table-secondary">{formatAnomalyThresholds(locale,incident.currency,incident.minimumAbsoluteIncrease,
                  incident.minimumRelativeIncreaseBps)}</span>
              {/if}
            </td>
            <td>{formatAlertValue(locale,incident.expected,incident.currency,'money')}</td>
            <td>{formatAlertValue(locale,incident.observed,incident.currency,'money')}</td>
            <td>{incident.delta === null ? t(locale,'common.unknown') : formatAlertValue(locale,incident.delta,incident.currency,'money')}</td>
            <td>
              {#if incident.resolvedDay}
                <span class="tag tag-neutral">{t(locale,'alerts.resolved')}</span>
                <span class="table-secondary">
                  <time datetime={incident.resolvedDay}>{formatCalendarDate(locale,incident.resolvedDay)}</time>{#if reportingTimeZone} · {reportingTimeZone}{/if}
                </span>
              {:else}
                <span class="tag tag-warning">{t(locale,'alerts.open')}</span>
              {/if}
            </td>
            <td>
              {#if incident.acknowledgedAt}
                <span class="tag tag-neutral">{t(locale,'anomaly.acknowledged')}</span>
              {:else}
                <form method="POST" action={acknowledgeAction}>
                  <input type="hidden" name="id" value={incident.id} />
                  <button type="submit">{t(locale,'anomaly.acknowledge')}</button>
                </form>
              {/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
  {#if previousHref || nextHref}
    <nav class="filter-bar incident-pagination" aria-labelledby="anomaly-incidents-title">
      {#if previousHref}
        <a class="button button-secondary" href={previousHref} rel="prev">{t(locale,'projects.previous')}</a>
      {/if}
      <span class="table-secondary" aria-current="page">
        {t(locale,'providerDashboard.numberedPage',{page:formatNumber(locale,currentPage)})}
      </span>
      {#if nextHref}
        <a class="button button-secondary" href={nextHref} rel="next">{t(locale,'projects.next')}</a>
      {/if}
    </nav>
  {/if}
</section>

<style>
  #anomaly-incidents-title,
  tr:target {
    scroll-margin-block-start: calc(var(--topbar-height, 56px) + 1rem);
  }

  .incident-pagination {
    align-items: center;
    border-block-start: 1px solid var(--border);
  }
</style>
