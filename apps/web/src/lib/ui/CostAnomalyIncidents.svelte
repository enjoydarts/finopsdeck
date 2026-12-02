<script lang="ts">
  import { formatCalendarDate, t, type Locale } from '$lib/i18n';
  import { formatAlertValue, formatAnomalyThresholds } from '$lib/alert-values';
  import { providerText } from '$lib/providers';
  import type { CostAnomalyIncident } from '$lib/server/cost-anomaly-incidents';

  let { locale, incidents }: { locale: Locale; incidents: readonly CostAnomalyIncident[] } = $props();

  const kindKeys = {
    new_spend:'anomaly.newSpend', spike:'anomaly.spike', sustained_increase:'anomaly.sustained'
  } as const;
</script>

<section class="panel" aria-labelledby="anomaly-incidents-title">
  <header class="panel-heading">
    <h2 id="anomaly-incidents-title">{t(locale,'anomaly.incidents')}</h2>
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
          {@const sourceLink = '/dashboards/' + incident.provider + '?' + new URLSearchParams({
            connection:incident.connectionId,from:incident.baselineStart,to:incident.resolvedDay ?? incident.lastAnomalyDay
          })}
          <tr id={'cost-anomaly-' + incident.id}>
            <td>
              <a href={sourceLink}>{incident.connectionLabel}</a>
              <span class="table-secondary">{providerText(locale,incident.provider,'name')}</span>
            </td>
            <td>
              {t(locale,kindKeys[incident.kind])}
              <time class="table-secondary" datetime={date}>{formatCalendarDate(locale,date)}</time>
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
                <time class="table-secondary" datetime={incident.resolvedDay}>{formatCalendarDate(locale,incident.resolvedDay)}</time>
              {:else}
                <span class="tag tag-warning">{t(locale,'alerts.open')}</span>
              {/if}
            </td>
            <td>
              {#if incident.acknowledgedAt}
                <span class="tag tag-neutral">{t(locale,'anomaly.acknowledged')}</span>
              {:else}
                <form method="POST" action="?/acknowledgeAnomaly">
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
</section>
