<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatDateTime,formatNumber,t } from '$lib/i18n';
  import type { PageProps } from './$types';

  let { data,form }: PageProps = $props();
  let locale = $derived(data.locale);
  let failure = $derived(form?.failure);
  let report = $derived(form?.report);

  const failureKeys = {
    bad_file:'ociCostReport.badFile',
    limit:'ociCostReport.limitError',
    duplicate:'ociCostReport.duplicate',
    correction_cycle:'ociCostReport.correctionCycle',
    scope_mismatch:'ociCostReport.scopeMismatch',
    period_mismatch:'ociCostReport.periodMismatch'
  } as const;
  const facts = [
    ['previous','costChanges.previous'],
    ['current','costChanges.current'],
    ['delta','metric.delta'],
    ['volume','ociCostReport.volume'],
    ['rate','ociCostReport.rate'],
    ['residual','ociCostReport.residual']
  ] as const;
  const sides = ['previous','current'] as const;

  function quantity(value: string) {
    const fraction = value.split('.')[1]?.length ?? 0;
    return formatNumber(locale,value,{maximumFractionDigits:Math.max(3,fraction)});
  }

  function money(value: string | null,currency: string) {
    return value === null ? t(locale,'common.unknown') : formatAlertValue(locale,value,currency,'money');
  }
</script>

<svelte:head>
  <title>{t(locale,'ociCostReport.title')} · {t(locale,'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href="/costs/changes">{t(locale,'costChanges.title')}</a>
    <h1>{t(locale,'ociCostReport.title')}</h1>
    <p class="page-description">{t(locale,'ociCostReport.description')}</p>
  </div>
</header>

<section class="panel panel-detail">
  <p id="oci-report-scope">{t(locale,'ociCostReport.scopeHelp')}</p>
  <p id="oci-report-limits">
    {t(locale,'ociCostReport.limits',{
      files:formatNumber(locale,data.limits.files),size:formatNumber(locale,data.limits.csvBytes / 1024),
      rows:formatNumber(locale,data.limits.rows)
    })}
  </p>
  <form class="report-form" method="POST" enctype="multipart/form-data" action="?/compare" aria-describedby="oci-report-scope oci-report-limits">
    <label class="field">
      <span>{t(locale,'ociCostReport.previousFiles')}</span>
      <input type="file" name="previous" accept=".csv,.gz,text/csv,application/gzip" multiple required />
    </label>
    <label class="field">
      <span>{t(locale,'ociCostReport.currentFiles')}</span>
      <input type="file" name="current" accept=".csv,.gz,text/csv,application/gzip" multiple required />
    </label>
    <div><button class="button button-primary" type="submit">{t(locale,'ociCostReport.compare')}</button></div>
  </form>
  {#if failure}
    <p class="report-error" role="alert">
      {#if failure.state === 'schema'}
        {t(locale,'ociCostReport.schema',{file:formatNumber(locale,failure.file)})}
      {:else if failure.state === 'row'}
        {t(locale,'ociCostReport.badRow',{file:formatNumber(locale,failure.file),row:formatNumber(locale,failure.row)})}
      {:else}
        {t(locale,failureKeys[failure.state])}
      {/if}
    </p>
  {/if}
</section>

{#if report}
  <section class="panel" aria-labelledby="oci-report-result">
    <header class="panel-heading">
      <div>
        <h2 id="oci-report-result">{t(locale,'ociCostReport.observedSpans')}</h2>
        <p>{t(locale,'ociCostReport.method')}</p>
      </div>
    </header>
    <dl class="data-facts">
      {#each sides as side (side)}
        {@const span = report.spans[side]}
        <div>
          <dt>{t(locale,side === 'previous' ? 'costChanges.previous' : 'costChanges.current')}</dt>
          <dd>
            <time datetime={span.start}>{formatDateTime(locale,'UTC',span.start)}</time>
            <span aria-hidden="true"> – </span>
            <time datetime={span.end}>{formatDateTime(locale,'UTC',span.end)}</time> UTC
          </dd>
        </div>
      {/each}
    </dl>
  </section>
  {#each report.comparisons as comparison (comparison.currency)}
    {@const headingId = 'oci-report-' + comparison.currency}
    {@const groupsId = headingId + '-groups'}
    <section class="panel" aria-labelledby={headingId}>
      <header class="panel-heading">
        <h2 id={headingId}>{comparison.currency}</h2>
      </header>
      <dl class="data-facts">
        {#each facts as [field,key] (field)}
          <div>
            <dt>{t(locale,key)}</dt>
            <dd class="numeric-value">{money(comparison[field],comparison.currency)}</dd>
          </div>
        {/each}
      </dl>
      {#if comparison.matched}
        <details class="driver-details">
          <summary id={groupsId}>{t(locale,'ociCostReport.matched')} ({formatNumber(locale,comparison.matched)})</summary>
          {#if comparison.matched > comparison.groups.length}
            <p>{t(locale,'ociCostReport.more',{count:formatNumber(locale,comparison.matched - comparison.groups.length)})}</p>
          {/if}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
          <div class="table-scroll" role="region" tabindex="0" aria-labelledby={groupsId}>
            <table aria-labelledby={groupsId}>
              <thead>
                <tr>
                  <th scope="col">{t(locale,'costChanges.service')}</th>
                  <th scope="col">{t(locale,'ociCostReport.sku')}</th>
                  <th scope="col">{t(locale,'ociCostReport.unit')}</th>
                  <th scope="col">{t(locale,'ociCostReport.beforeQuantity')}</th>
                  <th scope="col">{t(locale,'ociCostReport.afterQuantity')}</th>
                  <th scope="col">{t(locale,'ociCostReport.beforePrice')}</th>
                  <th scope="col">{t(locale,'ociCostReport.afterPrice')}</th>
                  <th scope="col">{t(locale,'ociCostReport.volume')}</th>
                  <th scope="col">{t(locale,'ociCostReport.rate')}</th>
                </tr>
              </thead>
              <tbody>
                {#each comparison.groups as group (group)}
                  <tr>
                    <th scope="row">
                      {group.service}
                      <dl class="driver-scope">
                        <div><dt>{t(locale,'ociCostReport.tenancy')}</dt><dd>{group.tenancy}</dd></div>
                        <div><dt>{t(locale,'ociCostReport.subscription')}</dt><dd>{group.subscription}</dd></div>
                        <div><dt>{t(locale,'ociCostReport.region')}</dt><dd>{group.region}</dd></div>
                        <div><dt>{t(locale,'ociCostReport.compartment')}</dt><dd>{group.compartment}</dd></div>
                        {#if group.resource}<div><dt>{t(locale,'metric.resource')}</dt><dd>{group.resource}</dd></div>{/if}
                      </dl>
                    </th>
                    <td>{group.sku}</td>
                    <td>{group.unit}</td>
                    <td class="numeric-value">{quantity(group.previousQuantity)}</td>
                    <td class="numeric-value">{quantity(group.currentQuantity)}</td>
                    <td class="numeric-value">{money(group.previousPrice,comparison.currency)}</td>
                    <td class="numeric-value">{money(group.currentPrice,comparison.currency)}</td>
                    <td class="numeric-value">{money(group.volume,comparison.currency)}</td>
                    <td class="numeric-value">{money(group.rate,comparison.currency)}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        </details>
      {:else if comparison.delta !== null}
        <p class="panel-empty">{t(locale,'ociCostReport.unmatched')}</p>
      {/if}
    </section>
  {/each}
{/if}

<style>
  .report-form {
    display: grid;
    gap: 0.75rem;
    margin-block-start: 0.75rem;
  }

  .report-form input {
    max-inline-size: 100%;
  }

  .report-error {
    margin-block-start: 0.75rem;
    color: var(--danger);
  }

  .driver-details {
    padding: 1rem;
    border-block-start: 1px solid var(--border);
  }

  .driver-scope {
    max-inline-size: 24ch;
    min-inline-size: 17ch;
    margin-block-start: 0.35rem;
    font-weight: normal;
    font-size: 0.875rem;
  }

  .driver-scope dd,
  .data-facts dd {
    overflow-wrap: anywhere;
  }
</style>
