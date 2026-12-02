<script lang="ts">
  import { formatDateTime, t } from '$lib/i18n';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import { alertKind } from '$lib/ui/measurements';
  import { formatAlertValue, formatQuotaThreshold } from '$lib/alert-values';
  import { providerText } from '$lib/providers';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  let locale = $derived(data.locale);
  let timeZone = $derived(data.settings.timeZone);
  let actionable = $derived(data.alerts.some(event => !event.resolvedAt));
  const channelNames = { slack: 'Slack', discord: 'Discord' };
  const deliveryLabels = {
    sent: 'notifications.sent', failed: 'notifications.failed', pending: 'notifications.pending', unconfirmed: 'common.unknown'
  } as const;
</script>

<svelte:head>
  <title>{t(locale, 'alerts.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale, 'alerts.title')}</h1>
    <p class="page-description">{t(locale, 'alerts.description')}</p>
  </div>
  <div class="flex flex-wrap gap-2">
    <a class="button button-secondary" href="/alerts/rules">{t(locale, 'alertRules.title')}</a>
    <a class="button button-secondary" href="/alerts/channels">{t(locale, 'notifications.title')}</a>
  </div>
</header>

<FormFeedback {locale} feedback={form} />

<section class="panel" aria-labelledby="alerts-history">
  <header class="panel-heading">
    <div>
      <h2 id="alerts-history">{t(locale, 'alerts.history')}</h2>
      {#if data.alerts.length}<p>{t(locale, 'alerts.severityHelp')}</p>{/if}
    </div>
  </header>
  {#if data.alerts.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby="alerts-history" tabindex="0">
      <table aria-labelledby="alerts-history">
        <thead>
          <tr>
            <th scope="col">{t(locale, 'alerts.rule')}</th>
            <th scope="col">{t(locale, 'common.connection')}</th>
            <th scope="col">{t(locale, 'alerts.severity')}</th>
            <th scope="col">{t(locale, 'alerts.observed')}</th>
            <th scope="col">{t(locale, 'balanceRules.threshold')}</th>
            <th scope="col">{t(locale, 'notifications.title')}</th>
            <th scope="col">{t(locale, 'common.status')}</th>
            <th scope="col">{t(locale, 'alerts.detected')}</th>
            <th scope="col">{t(locale, 'alerts.resolvedAt')}</th>
            {#if actionable}<th scope="col">{t(locale, 'common.actions')}</th>{/if}
          </tr>
        </thead>
        <tbody>
          {#each data.alerts as alert (alert.id)}
            {@const details = alert.reading}
            <tr id={'alert-' + alert.id} tabindex="-1">
              <th scope="row">
                {alertKind(locale, alert.kind)}
                {#if details}
                  <span class="table-secondary">{providerText(locale, details.providerId, details.metricId)} · {details.resourceId}</span>
                  {#if details.periodEnd}
                    <span class="table-secondary">
                      {t(locale, alert.kind === 'quota_threshold' ? 'metric.resetAt' : 'metric.periodEnd')}
                      <time datetime={details.periodEnd}>{formatDateTime(locale, timeZone, details.periodEnd)}</time>
                    </span>
                  {/if}
                {/if}
              </th>
              <td>
                <a href={'/connections/' + encodeURIComponent(alert.connectionId)}>{alert.connectionLabel}</a>
              </td>
              <td><span class={['tag', alert.critical ? 'critical' : 'tag-warning']}>
                {t(locale, alert.critical ? 'alerts.critical' : 'alerts.warning')}
              </span></td>
              {#if details}
                <td>{formatAlertValue(locale, details.amount, details.currency, details.unit)}</td>
                <td>
                  {#if alert.kind === 'quota_threshold'}
                    {formatQuotaThreshold(locale, details.threshold)}
                    <span class="table-secondary">{t(locale, 'metric.limit')} · {formatAlertValue(locale, details.limit, details.currency, details.unit)}</span>
                  {:else}
                    {formatAlertValue(locale, details.threshold, details.currency, details.unit)}
                  {/if}
                </td>
              {:else}
                <td colspan="2">{t(locale, 'alerts.noReading')}</td>
              {/if}
              <td>
                {#each alert.deliveries as delivery (delivery.channel)}
                  <div>{channelNames[delivery.channel]} · {t(locale, deliveryLabels[delivery.state])}</div>
                {:else}
                  {t(locale, 'alerts.noDeliveryRecord')}
                {/each}
              </td>
              <td>
                <span class={['tag', alert.resolvedAt ? 'tag-good' : 'tag-warning']}>
                  {t(locale, alert.resolvedAt ? 'alerts.resolved' : 'alerts.open')}
                </span>
              </td>
              <td><time datetime={alert.createdAt}>{formatDateTime(locale, timeZone, alert.createdAt)}</time></td>
              <td>
                {#if alert.resolvedAt}
                  <time datetime={alert.resolvedAt}>{formatDateTime(locale, timeZone, alert.resolvedAt)}</time>
                {:else}
                  {t(locale, 'common.emptyValue')}
                {/if}
              </td>
              {#if actionable}<td>
                {#if !alert.resolvedAt}
                  <form method="POST" action="?/resolve">
                    <input type="hidden" name="alertId" value={alert.id} />
                    <button type="submit" class="button button-secondary button-compact">
                      {t(locale, 'alerts.resolve')}
                    </button>
                  </form>
                {/if}
              </td>{/if}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <div class="panel-empty">
      <p>{t(locale, 'alerts.empty')}</p>
      <a class="button button-secondary mt-3" href="/alerts/rules">{t(locale, 'alertRules.title')}</a>
    </div>
  {/if}
</section>

<style>
  .critical { color: var(--danger); background: var(--danger-soft); }
  tr:target { background: var(--surface-hover); scroll-margin-block-start: 72px; }
  tr:target th { box-shadow: inset 3px 0 var(--accent); }
</style>
