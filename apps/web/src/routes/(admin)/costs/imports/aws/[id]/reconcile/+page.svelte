<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatNumber, t } from '$lib/i18n';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  let locale = $derived(data.locale);
  let { aws, invoice, result } = $derived(data.comparison);
  let { page, pages } = $derived(data.pagination);
  const awsPath = '/costs/imports/aws';
  const focusPath = '/costs/imports/focus';

  type Ready = Extract<PageProps['data']['comparison']['result'], { state: 'ready' }>;
  type Amounts = NonNullable<Ready['rows'][number]['delta']> & { lines?: number };
  const reconcileStatuses = {
    matched: 'awsReconcile.matched',
    different: 'awsReconcile.different',
    missingInvoice: 'awsReconcile.missingInvoice',
    missingAws: 'awsReconcile.missingAws',
    identityUnknown: 'awsReconcile.identityUnknown',
    currencyMismatch: 'awsReconcile.currencyMismatch',
    notIssued: 'awsReconcile.notIssued'
  } as const;
  const invoiceStatuses = {
    Open: 'focusInvoice.statusOpen',
    Issued: 'focusInvoice.statusIssued',
    Voided: 'focusInvoice.statusVoided'
  } as const;
  const amountLabels = [
    ['total', 'awsReconcile.total'],
    ['nonTax', 'awsReconcile.nonTax'],
    ['tax', 'awsReconcile.tax']
  ] as const;
  const utcOptions = {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
    timeZone: 'UTC', timeZoneName: 'short'
  } as const;

  let awsHref = $derived(awsPath + '?' + new URLSearchParams({batch: aws.id}) + '#aws-focus-batch');
  let invoiceHref = $derived(focusPath + '?' + new URLSearchParams({batch: invoice.id, compareAws: aws.id}) +
    '#focus-invoice-batch');
  let chooseHref = $derived(focusPath + '?' + new URLSearchParams({compareAws: aws.id}) + '#focus-invoice-history');
  let billingMonth = $derived(new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long', timeZone: 'UTC' })
    .format(new Date(aws.billingMonth + '-01T00:00:00Z')));
  let utcFormatter = $derived(new Intl.DateTimeFormat(locale, utcOptions));
  let utcMillisFormatter = $derived(new Intl.DateTimeFormat(locale, { ...utcOptions, fractionalSecondDigits: 3 }));
  let pageNumbers = $derived([...new Set([1, Math.max(1, page - 1), page, Math.min(pages, page + 1), pages])]);

  function pageHref(target: number) {
    const query = new URLSearchParams({invoice: invoice.id});
    if (target > 1) query.set('page', String(target));
    return awsPath + '/' + aws.id + '/reconcile?' + query + '#reconcile-results';
  }

  function formatUtc(value: string) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return t(locale, 'common.unknown');
    return (date.getUTCMilliseconds() ? utcMillisFormatter : utcFormatter).format(date);
  }
</script>

<svelte:head>
  <title>{t(locale, 'awsReconcile.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale, 'awsReconcile.title')}</h1>
    <p class="page-description">{t(locale, 'awsReconcile.description')}</p>
  </div>
  <a class="button button-secondary" href={chooseHref}>{t(locale, 'awsReconcile.chooseAnother')}</a>
</header>

<div class="evidence">
  <section class="panel" aria-labelledby="reconcile-aws-execution">
    <header class="panel-heading">
      <h2 id="reconcile-aws-execution"><a href={awsHref}>{t(locale, 'awsReconcile.awsExecution')}</a></h2>
    </header>
    <dl class="overview-facts">
      <div>
        <dt>{t(locale, 'awsFocus.executionId')}</dt>
        <dd><bdi>{aws.executionId}</bdi></dd>
      </div>
      <div>
        <dt>{t(locale, 'awsFocus.billingMonth')}</dt>
        <dd><time datetime={aws.billingMonth}>{billingMonth}</time></dd>
      </div>
      <div>
        <dt>{t(locale, 'awsReconcile.archivedAt')}</dt>
        <dd>{@render utc(aws.createdAt)}</dd>
      </div>
    </dl>
  </section>

  <section class="panel" aria-labelledby="reconcile-invoice-delivery">
    <header class="panel-heading">
      <h2 id="reconcile-invoice-delivery"><a href={invoiceHref}>{t(locale, 'focusInvoice.title')}</a></h2>
    </header>
    <dl class="overview-facts">
      <div><dt>{t(locale, 'invoiceImport.issuer')}</dt><dd><bdi>{invoice.issuer}</bdi></dd></div>
      <div><dt>{t(locale, 'invoiceImport.billingAccountId')}</dt><dd><bdi>{invoice.accountId}</bdi></dd></div>
      <div><dt>{t(locale, 'invoiceImport.billingPeriodStart')}</dt><dd>{@render utc(invoice.periodStart)}</dd></div>
      <div><dt>{t(locale, 'invoiceImport.billingPeriodEnd')}</dt><dd>{@render utc(invoice.periodEnd)}</dd></div>
      <div><dt>{t(locale, 'focusInvoice.delivery')}</dt><dd>{@render utc(invoice.deliveredAt)}</dd></div>
    </dl>
  </section>
</div>

<section class="panel" aria-labelledby="reconcile-results" data-aws-invoice-reconciliation data-reconcile-state={result.state}>
  <header class="panel-heading">
    <div>
      <h2 id="reconcile-results">{t(locale, 'awsReconcile.results')}</h2>
      {#if result.state === 'ready'}
        <p>{t(locale, 'awsReconcile.comparisonHelp')}</p>
      {/if}
    </div>
  </header>
  {#if result.state === 'scope'}
    <p class="panel-empty">{t(locale, 'awsReconcile.scope')}</p>
  {:else}
    {#if result.unassignedRows}
      <p class="panel-note unassigned">{t(locale, 'awsReconcile.unassigned', {
        count: formatNumber(locale, result.unassignedRows)
      })}</p>
    {/if}
    {#if result.rows.length}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
      <div class="table-scroll" role="region" aria-labelledby="reconcile-results" tabindex="0">
        <table>
          <thead>
            <tr>
              <th scope="col">{t(locale, 'invoiceImport.invoiceId')}</th>
              <th scope="col">{t(locale, 'common.status')}</th>
              <th scope="col">{t(locale, 'awsReconcile.invoiceAmounts')}</th>
              <th scope="col">{t(locale, 'awsReconcile.awsAmounts')}</th>
              <th scope="col">{t(locale, 'awsReconcile.delta')}</th>
            </tr>
          </thead>
          <tbody>
            {#each result.rows as row (JSON.stringify([row.invoiceId, row.currency]))}
              <tr data-aws-invoice-row data-reconcile-state={row.state}>
                <th scope="row" class="invoice-id">
                  <bdi>{row.invoiceId}</bdi>
                  <span class="table-secondary">{row.currency}</span>
                  {#if row.invoiceStatus}
                    <span class="table-secondary">{t(locale, invoiceStatuses[row.invoiceStatus])}</span>
                  {/if}
                </th>
                <td><strong>{t(locale, reconcileStatuses[row.state])}</strong></td>
                <td class="amounts">{@render amounts(row.invoice, row.currency)}</td>
                <td class="amounts">{@render amounts(row.aws, row.currency)}</td>
                <td class="amounts">{@render amounts(row.delta, row.currency)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      {#if pages > 1}
        <nav class="pagination" aria-labelledby="reconcile-page-status" data-aws-reconcile-pagination
          data-sveltekit-preload-data="off">
          <p id="reconcile-page-status">{t(locale, 'providerDashboard.pageStatus', {
            page: formatNumber(locale, page), pages: formatNumber(locale, pages)
          })}</p>
          <div class="page-links">
            {#if page > 1}
              <a class="button button-secondary" href={pageHref(page - 1)} rel="prev">
                {t(locale, 'projects.previous')}
              </a>
            {/if}
            {#each pageNumbers as number, index (number)}
              {@const label = formatNumber(locale, number)}
              {#if number - (pageNumbers[index - 1] ?? number) > 1}
                <span class="page-gap" aria-hidden="true">…</span>
              {/if}
              <a class={['button', number === page ? 'button-primary' : 'button-secondary']}
                href={pageHref(number)} aria-current={number === page ? 'page' : undefined}
                aria-label={t(locale, 'providerDashboard.numberedPage', {page: label})}>{label}</a>
            {/each}
            {#if page < pages}
              <a class="button button-secondary" href={pageHref(page + 1)} rel="next">{t(locale, 'projects.next')}</a>
            {/if}
          </div>
        </nav>
      {/if}
    {:else}
      <p class="panel-empty">{t(locale, 'awsReconcile.empty')}</p>
    {/if}
  {/if}
</section>

{#snippet utc(value: string)}
  <time datetime={value} title={value}>{formatUtc(value)}</time>
{/snippet}

{#snippet amounts(values: Amounts | null, currency: string)}
  {#if values}
    <dl class="amount-breakdown">
      {#each amountLabels as [field, label] (field)}
        <div>
          <dt>{t(locale, label)}</dt>
          <dd class={{ total: field === 'total', unavailable: values[field] === null }}>
            <bdi>{values[field] === null
              ? t(locale, 'awsReconcile.noValue')
              : formatAlertValue(locale, values[field], currency, 'money')}</bdi>
          </dd>
        </div>
      {/each}
      {#if values.lines !== undefined}
        <div><dt>{t(locale, 'awsReconcile.sourceRows')}</dt><dd>{formatNumber(locale, values.lines)}</dd></div>
      {/if}
    </dl>
  {:else}
    <span class="unavailable">{t(locale, 'awsReconcile.noValue')}</span>
  {/if}
{/snippet}

<style>
  .evidence {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 24rem), 1fr));
    gap: 1rem;
  }

  .evidence h2 a {
    font-size: inherit;
  }

  .unassigned {
    margin-block-start: 1rem;
  }

  .table-scroll th {
    white-space: normal;
  }

  .table-scroll tbody > tr > * {
    vertical-align: top;
  }

  .invoice-id {
    overflow-wrap: anywhere;
  }

  .amounts {
    min-inline-size: 10rem;
  }

  .amount-breakdown {
    display: grid;
    gap: 0.42rem;
  }

  .amount-breakdown dt,
  .unavailable {
    color: var(--muted);
    font-size: 0.79rem;
  }

  .amount-breakdown dd {
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
  }

  .total {
    font-weight: 650;
  }

  .pagination,
  .page-links {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
  }

  .pagination {
    justify-content: space-between;
    gap: 0.5rem 1rem;
    padding: 12px 16px;
    border-block-start: 1px solid var(--border);
  }

  .page-links {
    gap: 0.35rem;
  }

  .page-links .button {
    min-inline-size: 44px;
    padding-inline: 0.5rem;
    font-variant-numeric: tabular-nums;
  }

  .page-gap {
    color: var(--muted);
  }
</style>
