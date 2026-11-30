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
    <h2 id="alerts-history">{t(locale, 'alerts.history')}</h2>
  </header>
  {#if data.alerts.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby="alerts-history" tabindex="0">
      <table aria-labelledby="alerts-history">
        <thead>
          <tr>
            <th scope="col">{t(locale, 'alerts.rule')}</th>
            <th scope="col">{t(locale, 'common.connection')}</th>
            <th scope="col">{t(locale, 'alerts.details')}</th>
            <th scope="col">{t(locale, 'common.status')}</th>
            <th scope="col">{t(locale, 'alerts.detected')}</th>
            <th scope="col">{t(locale, 'alerts.resolvedAt')}</th>
            <th scope="col">{t(locale, 'common.actions')}</th>
          </tr>
        </thead>
        <tbody>
          {#each data.alerts as alert (alert.id)}
            {@const details = alert.details}
            <tr>
              <th scope="row">{alertKind(locale, alert.kind)}</th>
              <td>
                <a href={'/connections/' + encodeURIComponent(alert.connectionId)}>{alert.connectionLabel}</a>
              </td>
              <td>
                {#if details}
                  <div>{providerText(locale, details.providerId, details.metricId)} · {details.resourceId}</div>
                  <div>
                    {formatAlertValue(locale, details.amount, details.currency, details.unit)}
                    /
                    {formatAlertValue(locale, details.limit, details.currency, details.unit)}
                    {#if alert.kind === 'quota_threshold'}
                      ({formatQuotaThreshold(locale, details.threshold)})
                    {/if}
                  </div>
                  <div>
                    {t(locale, alert.kind === 'quota_threshold' ? 'metric.resetAt' : 'metric.periodEnd')}
                    <time datetime={details.periodEnd}>{formatDateTime(locale, timeZone, details.periodEnd)}</time>
                  </div>
                {:else}
                  {t(locale, 'common.emptyValue')}
                {/if}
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
              <td>
                {#if !alert.resolvedAt}
                  <form method="POST" action="?/resolve">
                    <input type="hidden" name="alertId" value={alert.id} />
                    <button type="submit" class="button button-secondary button-compact">
                      {t(locale, 'alerts.resolve')}
                    </button>
                  </form>
                {/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <p class="panel-empty">{t(locale, 'alerts.empty')}</p>
  {/if}
</section>
