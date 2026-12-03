<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatCalendarDate, formatDateTime, formatNumber, t } from '$lib/i18n';
  import { collectionError, lookup } from '$lib/ui/measurements';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const locale = $derived(data.locale);
  const report = $derived(form?.report);
  const errorLabels = {
    credentialsChanged: 'githubRepositoryCost.credentialsChanged',
    invalidDate: 'githubRepositoryCost.invalidDate',
    receiptChanged: 'githubRepositoryCost.receiptChanged',
    unavailable: 'githubRepositoryCost.unavailable',
    unverified: 'githubRepositoryCost.unverified'
  } as const;

  function errorMessage(code: string): string {
    const key = lookup(errorLabels, code);
    return key ? t(locale, key) : collectionError(locale, code);
  }
</script>

<svelte:head>
  <title>{t(locale, 'githubRepositoryCost.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href={'/connections/' + encodeURIComponent(data.connection.id) + '?view=billing'}>
      {data.connection.label}
    </a>
    <h1>{t(locale, 'githubRepositoryCost.title')}</h1>
    <p id="github-repository-scope" class="page-description">{t(locale, 'githubRepositoryCost.scope')}</p>
  </div>
  <span class="tag tag-neutral">{t(locale, 'providers.verificationExperimental')}</span>
</header>

<section class="panel form-panel panel-detail" aria-label={t(locale, 'githubRepositoryCost.fetch')}>
  <form class="filter-bar report-form" method="POST" action="?/read" aria-describedby="github-repository-scope">
    <label class="field">
      <span>{t(locale, 'anomaly.githubDate')}</span>
      <input name="date" type="date" value={form?.date ?? data.date} min={data.earliestDate} max={data.date}
        required disabled={!data.available} />
    </label>
    <button type="submit" class="button button-primary" disabled={!data.available}>
      {t(locale, 'githubRepositoryCost.fetch')}
    </button>
  </form>
  {#if form?.error}
    <p class="report-error" role="alert" data-github-repository-state="error">
      {errorMessage(form.error)}
      {#if 'retryAt' in form && typeof form.retryAt === 'number'}
        <span class="report-retry">{t(locale, 'openaiCost.retryAfter', { when: formatDateTime(locale, 'UTC', form.retryAt) })}</span>
      {/if}
    </p>
  {:else if !data.available}
    <p role="status" data-github-repository-state="unavailable">{t(locale, 'githubRepositoryCost.unavailable')}</p>
  {/if}
  <a href="https://docs.github.com/en/rest/billing/usage#get-billing-usage-report-for-an-organization" target="_blank" rel="noreferrer">
    {t(locale, 'githubRepositoryCost.reference')}
  </a>
</section>

{#if report}
  <section class="panel panel-detail" aria-labelledby="github-repository-result" data-github-repository-report="ready">
    <header class="panel-heading">
      <h2 id="github-repository-result"><time datetime={report.date}>{formatCalendarDate(locale, report.date)}</time> UTC</h2>
    </header>
    <dl class="data-facts">
      <div>
        <dt>{t(locale, 'githubRepositoryCost.total')}</dt>
        <dd class="numeric-value" data-github-repository-total={report.total}>
          <bdi>{formatAlertValue(locale, report.total, report.currency, 'money')}</bdi>
        </dd>
      </div>
      <div>
        <dt>{t(locale, 'metric.observed')}</dt>
        <dd><time datetime={report.observedAt}>{formatDateTime(locale, 'UTC', report.observedAt)} UTC</time></dd>
      </div>
    </dl>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby="github-repository-result" tabindex="0">
      <table>
        <thead>
          <tr>
            <th scope="col">{t(locale, 'githubRepositoryCost.repository')}</th>
            <th scope="col" class="numeric-value">{t(locale, 'githubRepositoryCost.netAmount')}</th>
          </tr>
        </thead>
        <tbody>
          {#each report.repositories as row (row.repository)}
            <tr>
              <th scope="row" class="repository-name"><bdi>{row.repository}</bdi></th>
              <td class="numeric-value" data-github-repository-amount={row.amount}>
                <bdi>{formatAlertValue(locale, row.amount, report.currency, 'money')}</bdi>
              </td>
            </tr>
          {/each}
          {#if report.other}
            <tr>
              <th scope="row" class="repository-name">
                {t(locale, 'githubRepositoryCost.other', { count: formatNumber(locale, report.other.count) })}
              </th>
              <td class="numeric-value" data-github-repository-amount={report.other.amount}>
                <bdi>{formatAlertValue(locale, report.other.amount, report.currency, 'money')}</bdi>
              </td>
            </tr>
          {/if}
          <tr>
            <th scope="row" class="repository-name">{t(locale, 'githubRepositoryCost.unattributed')}</th>
            <td class="numeric-value" data-github-repository-amount={report.unattributed}>
              <bdi>{formatAlertValue(locale, report.unattributed, report.currency, 'money')}</bdi>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
{/if}

<style>
  .report-form { margin-block-end: .75rem; padding: 0; }
  .report-error { color: var(--danger); }
  .report-retry { display: block; }
  .repository-name { min-inline-size: 7rem; overflow-wrap: anywhere; white-space: normal; }
</style>
