<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatNumber, formatQuantity, t } from '$lib/i18n';
  import MetricTimeSeries from '$lib/ui/MetricTimeSeries.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  type Display = NonNullable<NonNullable<PageProps['data']['batch']>['report']>;
  const importsPath = '/costs/imports';
  const vercelPath = importsPath + '/vercel';
  const batchHeading = 'vercel-usage-batch';
  const previewHeading = 'vercel-usage-preview';
  const historyHeading = 'vercel-usage-history';
  const vercelTimeZone = 'America/Los_Angeles';
  const periodLabels = {
    daily: 'scheduledReports.daily',
    weekly: 'scheduledReports.weekly',
    monthly: 'scheduledReports.monthly',
  } as const;
  const dimensionLabels = { project: 'projects.project', region: 'ociCostReport.region' } as const;
  const categories = { usage: 'nav.usage', subscription: 'providers.capabilitySubscription' } as const;
  const cadences = {
    one_time: 'vercelUsage.cadenceOnce',
    annual: 'vercelUsage.cadenceYear',
    monthly: 'scheduledReports.monthly',
    quarterly: 'vercelUsage.cadenceQuarter',
    semi_annual: 'vercelUsage.cadenceHalf',
  } as const;
  const errors = {
    badFile: 'vercelUsage.errorFile',
    scope: 'vercelUsage.errorScope',
    limit: 'invoiceImport.issueLimit',
    unchanged: 'vercelUsage.errorUnchanged',
    expired: 'invoiceImport.errorExpired',
    missing: 'invoiceImport.errorMissing',
    undone: 'invoiceImport.errorUndone',
    invalid: 'vercelUsage.issueSchema',
  } as const;
  const issues = {
    json: 'vercelUsage.issueJson',
    schema: 'vercelUsage.issueSchema',
    period: 'vercelUsage.issuePeriod',
    limit: 'invoiceImport.issueLimit',
    detail: 'vercelUsage.issueDetail',
  } as const;

  const command = 'vercel billing usage --scope TEAM_SLUG --json > vercel-usage.json';
  const rangeCommand = 'vercel billing usage --scope TEAM_SLUG --since 2025-01-01 --until 2025-01-31 --breakdown daily --json > vercel-usage-daily.json';
  const groupCommand = 'vercel billing usage --scope TEAM_SLUG --group-by project --json > vercel-usage-projects.json';

  let locale = $derived(data.locale);
  let selected = $derived(data.batch?.batch.id ?? null);
  let selectedReport = $derived(data.batch?.report ?? null);
  let decimalFormatter = $derived(new Intl.NumberFormat(locale, { maximumFractionDigits: 100 }));
  let usdFormatter = $derived(new Intl.NumberFormat(locale, {
    style: 'currency', currency: 'USD', currencyDisplay: 'code', maximumFractionDigits: 100,
  }));

  function queryFor(batch: string | null, before: string | null, view: Display['view'] = 'services', page = 1) {
    const query = new URLSearchParams();
    if (batch) query.set('batch', batch);
    if (before) query.set('before', before);
    if (view !== 'services') query.set('view', view);
    if (page > 1) query.set('page', String(page));
    return query;
  }

  function hrefFor(
    batch: string | null, before: string | null, section: string, view?: Display['view'], page?: number,
  ) {
    const query = queryFor(batch, before, view, page);
    return vercelPath + (query.size ? '?' + query : '') + '#' + section;
  }

  function actionHref(action: 'preview' | 'confirm' | 'undo', section: string) {
    const query = queryFor(selected, data.history.before, selectedReport?.view, selectedReport?.page);
    return vercelPath + '?/' + action + (query.size ? '&' + query : '') + '#' + section;
  }

  function formatDecimal(value: string, formatter = decimalFormatter) {
    return (value.split('.')[1]?.length ?? 0) > 100 ? value : formatter.format(value as `${number}`);
  }

  function moneyOrNative(value: string, unit: string) {
    if (unit === 'USD' && (value.split('.')[1]?.length ?? 0) <= 100) {
      return formatDecimal(value, usdFormatter);
    }
    return formatDecimal(value) + ' ' + (unit === 'managed_infrastructure_units' ? 'MIU' : unit);
  }

  function chartDate(name: string, period: NonNullable<Display['breakdownPeriod']>) {
    if (name === 'Unknown') return null;
    if (period === 'daily') return name;
    if (period === 'monthly') return name + '-01';
    // ISO weeks start Monday. January 4 belongs to the first week of the ISO year.
    const year = name.slice(0, 4);
    const date = new Date(year + '-01-04T00:00:00Z');
    const daysSinceMonday = (date.getUTCDay() + 6) % 7;
    date.setUTCDate(4 - daysSinceMonday + (Number(name.slice(6)) - 1) * 7 + 3);
    if (date.getUTCFullYear() !== Number(year)) return null;
    date.setUTCDate(date.getUTCDate() - 3);
    return date.toISOString().slice(0, 10);
  }

  function chartSamples(report: Display) {
    if (report.view !== 'breakdown' || !report.breakdownPeriod) return [];
    const samples: { at: string; calendarDate: boolean; value: string }[] = [];
    const dates = new Set<string>();
    for (const { name, value } of report.chart) {
      const at = chartDate(name, report.breakdownPeriod);
      if (!at || dates.has(at) || !Number.isFinite(Number(value))) return [];
      dates.add(at);
      samples.push({ at, calendarDate: true, value });
    }
    return samples;
  }
</script>

<svelte:head>
  <title>{t(locale, 'vercelUsage.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale, 'vercelUsage.title')}</h1>
    <p class="page-description">{t(locale, 'vercelUsage.description')}</p>
  </div>
  <a class="button button-secondary" href={importsPath}>{t(locale, 'invoiceImport.title')}</a>
</header>

{#if form && form.state !== 'ready'}
  <p class="feedback feedback-error" id={previewHeading} role="alert">
    {t(locale, form.issue ? issues[form.issue.code] : errors[form.state])}
    {#if form.issue?.path} · <code>{form.issue.path}</code>{/if}
  </p>
{/if}

{#if data.canManage}
  <section class="panel" aria-labelledby="vercel-usage-upload">
    <header class="panel-heading">
      <div>
        <h2 id="vercel-usage-upload">{t(locale, 'vercelUsage.upload')}</h2>
        <p id="vercel-usage-limits">{t(locale, 'invoiceImport.limits', {
          size: formatQuantity(locale, data.limits.bytes, 'bytes'), rows: formatNumber(locale, data.limits.rows),
        })}</p>
      </div>
    </header>
    <div class="upload-grid">
      <form class="stack-form" method="POST" enctype="multipart/form-data" action={actionHref('preview', previewHeading)}>
        <label class="field">
          <span>{t(locale, 'vercelUsage.scope')}</span>
          <input name="scope" required maxlength="127" aria-describedby="vercel-usage-scope-help" />
        </label>
        <p id="vercel-usage-scope-help" class="help">{t(locale, 'vercelUsage.scopeHelp')}</p>
        <label class="field">
          <span>{t(locale, 'gcpBilling.file')}</span>
          <input type="file" name="source" accept=".json,application/json" required aria-describedby="vercel-usage-limits" />
        </label>
        <div><button class="button button-primary" type="submit">{t(locale, 'invoiceImport.preview')}</button></div>
      </form>
      <div class="guide">
        <h3>{t(locale, 'vercelUsage.guide')}</h3>
        <ol>
          <li>{t(locale, 'vercelUsage.guideScope')}</li>
          <li>{t(locale, 'vercelUsage.guideExport')}
            <pre><code>{command}</code></pre>
          </li>
        </ol>
        <details>
          <summary>{t(locale, 'vercelUsage.guideOptions')}</summary>
          <p>{t(locale, 'vercelUsage.guideDates')}</p>
          <pre><code>{rangeCommand}</code></pre>
          <p>{t(locale, 'vercelUsage.guideGroup')}</p>
          <pre><code>{groupCommand}</code></pre>
        </details>
        <p>{t(locale, 'vercelUsage.guideHobby')}</p>
        <a href="https://vercel.com/docs/cli/usage">{t(locale, 'common.docs')}</a>
      </div>
    </div>
  </section>
{/if}

{#if data.canManage && form?.state === 'ready'}
  {@const { preview } = form}
  <section class="panel" aria-labelledby={previewHeading}>
    <header class="panel-heading">
      <div>
        <h2 id={previewHeading}>{t(locale, 'invoiceImport.previewTitle')}</h2>
        <p>{t(locale, 'vercelUsage.reviewHint')}</p>
      </div>
    </header>
    {@render reportFacts(preview.report, preview.scope)}
    {#if preview.report.breakdownPeriod}
      <p class="panel-actions help">{t(locale, 'vercelUsage.timeView', {
        period: t(locale, periodLabels[preview.report.breakdownPeriod]),
      })} · {t(locale, 'vercelUsage.previewDetails')}</p>
    {:else if preview.report.groupDimension}
      <p class="panel-actions help">{t(locale, 'vercelUsage.groupView', {
        dimension: t(locale, dimensionLabels[preview.report.groupDimension]),
      })} · {t(locale, 'vercelUsage.previewDetails')}</p>
    {/if}
    {#if preview.report.pageCount > 1}
      <p class="panel-actions help">{t(locale, 'vercelUsage.previewLimited', {
        rows: formatNumber(locale, preview.report.rows.length),
      })}</p>
    {/if}
    {@render serviceTable(preview.report, previewHeading)}
    <form class="panel-actions" method="POST" action={actionHref('confirm', previewHeading)}>
      <input type="hidden" name="preview" value={preview.token} />
      <button class="button button-primary" type="submit">{t(locale, 'invoiceImport.confirm')}</button>
    </form>
  </section>
{/if}

<section class="panel" aria-labelledby={historyHeading}>
  <header class="panel-heading"><h2 id={historyHeading}>{t(locale, 'invoiceImport.history')}</h2></header>
  {#if data.history.rows.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby={historyHeading} tabindex="0">
      <table>
        <thead><tr>
          <th scope="col">{t(locale, 'invoiceImport.importedAt')}</th>
          <th scope="col">{t(locale, 'vercelUsage.scope')}</th>
          <th scope="col">{t(locale, 'common.period')}</th>
          <th scope="col">{t(locale, 'vercelUsage.gross')}</th>
          <th scope="col">{t(locale, 'common.status')}</th>
        </tr></thead>
        <tbody>
          {#each data.history.rows as batch (batch.id)}
            <tr>
              <th scope="row">
                <a href={hrefFor(batch.id, data.history.before, batchHeading)}
                  aria-current={batch.id === selected ? 'true' : undefined}>
                  <time datetime={batch.savedAt}>{formatDateTime(locale, data.settings.timeZone, batch.savedAt)}</time>
                </a>
              </th>
              <td>
                <bdi>{batch.scope}</bdi>
                {#if batch.context}<span class="table-secondary"><bdi>{batch.context}</bdi></span>{/if}
              </td>
              <td>{@render reportPeriod(batch.from, batch.to)}</td>
              <td class="numeric-value">{batch.totalCost === null ? t(locale, 'common.emptyValue') : moneyOrNative(batch.totalCost, batch.costUnit)}</td>
              <td>{t(locale, batch.undoneAt ? 'invoiceImport.undone' : 'invoiceImport.active')}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <p class="panel-empty">{t(locale, 'vercelUsage.emptyHistory')}</p>
  {/if}
  {#if data.history.before || data.history.next}
    <nav class="panel-actions action-row" aria-labelledby={historyHeading}>
      {#if data.history.before}
        <a class="button button-secondary" href={hrefFor(selected, null, historyHeading, selectedReport?.view, selectedReport?.page)}>
          {t(locale, 'invoiceImport.recent')}
        </a>
      {/if}
      {#if data.history.next}
        <a class="button button-secondary" href={hrefFor(selected, data.history.next, historyHeading, selectedReport?.view, selectedReport?.page)}>
          {t(locale, 'invoiceImport.older')}
        </a>
      {/if}
    </nav>
  {/if}
</section>

{#if data.batch}
  {@const { batch, report } = data.batch}
  <section class="panel" aria-labelledby={batchHeading}>
    <header class="panel-heading">
      <div>
        <h2 id={batchHeading}>{t(locale, 'invoiceImport.batch')}</h2>
        <p><time datetime={batch.savedAt}>{formatDateTime(locale, data.settings.timeZone, batch.savedAt)}</time></p>
      </div>
      {#if report && data.canManage}
        <a class="button button-secondary" href={vercelPath + '/' + encodeURIComponent(batch.id) + '/export'} download>
          {t(locale, 'vercelUsage.download')}
        </a>
      {/if}
    </header>
    {#if batch.undoneAt}
      <p class="panel-empty" role="status">{t(locale, 'invoiceImport.undoneAt', {
        date: formatDateTime(locale, data.settings.timeZone, batch.undoneAt),
      })}</p>
    {:else if report}
      {@const samples = chartSamples(report)}
      {@render reportFacts(report, batch.scope)}
      {#if report.breakdownPeriod || report.groupDimension}
        <nav class="panel-actions action-row" aria-label={t(locale, 'vercelUsage.views')}>
          <a class={['button', report.view === 'services' ? 'button-primary' : 'button-secondary']}
            aria-current={report.view === 'services' ? 'page' : undefined}
            href={hrefFor(batch.id, data.history.before, batchHeading)}>{t(locale, 'vercelUsage.serviceView')}</a>
          {#if report.breakdownPeriod}
            <a class={['button', report.view === 'breakdown' ? 'button-primary' : 'button-secondary']}
              aria-current={report.view === 'breakdown' ? 'page' : undefined}
              href={hrefFor(batch.id, data.history.before, batchHeading, 'breakdown')}>
              {t(locale, 'vercelUsage.timeView', { period: t(locale, periodLabels[report.breakdownPeriod]) })}
            </a>
          {/if}
          {#if report.groupDimension}
            <a class={['button', report.view === 'group' ? 'button-primary' : 'button-secondary']}
              aria-current={report.view === 'group' ? 'page' : undefined}
              href={hrefFor(batch.id, data.history.before, batchHeading, 'group')}>
              {t(locale, 'vercelUsage.groupView', { dimension: t(locale, dimensionLabels[report.groupDimension]) })}
            </a>
          {/if}
        </nav>
      {/if}
      {#if report.view !== 'services'}
        <p class="panel-actions help">{t(locale, 'vercelUsage.detailHint')}</p>
      {/if}
      {#if samples.length}
        <div class="panel-actions">
          <MetricTimeSeries {locale} timeZone={vercelTimeZone} label={t(locale, 'vercelUsage.gross')} mode="bar"
            grain={report.breakdownPeriod === 'monthly' ? 'monthly' : 'daily'}
            {samples}
            dateLabel={t(locale, 'vercelUsage.bucketStart')}
            formatValue={(value) => moneyOrNative(value, report.costUnit)} disclosureLabel={t(locale, 'vercelUsage.chart')} />
        </div>
      {/if}
      {@render serviceTable(report, batchHeading)}
      {#if report.pageCount > 1}
        <nav class="panel-actions action-row" aria-label={t(locale, 'vercelUsage.pages')}>
          {#if report.page > 1}
            <a class="button button-secondary" href={hrefFor(batch.id, data.history.before, batchHeading, report.view, report.page - 1)}>
              {t(locale, 'projects.previous')}
            </a>
          {/if}
          <p>{t(locale, 'providerDashboard.pageStatus', { page: formatNumber(locale, report.page), pages: formatNumber(locale, report.pageCount) })}</p>
          {#if report.page < report.pageCount}
            <a class="button button-secondary" href={hrefFor(batch.id, data.history.before, batchHeading, report.view, report.page + 1)}>
              {t(locale, 'projects.next')}
            </a>
          {/if}
        </nav>
      {/if}
      {#if data.canManage}
        <form class="panel-actions undo" method="POST" action={actionHref('undo', batchHeading)}>
          <input type="hidden" name="batchId" value={batch.id} />
          <p id="vercel-usage-undo-help" class="help">{t(locale, 'vercelUsage.undoHelp')}</p>
          <button class="button button-danger" type="submit" aria-describedby="vercel-usage-undo-help">
            {t(locale, 'invoiceImport.undo')}
          </button>
        </form>
      {/if}
    {/if}
  </section>
{/if}

{#snippet reportPeriod(from: string, to: string)}
  <time datetime={from}>{formatDateTime(locale, vercelTimeZone, from)}</time>
  –
  <time datetime={to}>{formatDateTime(locale, vercelTimeZone, to)}</time>
{/snippet}

{#snippet reportFacts(report: Display, scope: string)}
  <dl class="overview-facts">
    <div><dt>{t(locale, 'vercelUsage.context')}</dt><dd><bdi>{report.context}</bdi></dd></div>
    <div><dt>{t(locale, 'vercelUsage.scope')}</dt><dd><bdi>{scope}</bdi></dd></div>
    <div><dt>{t(locale, 'common.period')} · {vercelTimeZone}</dt><dd>{@render reportPeriod(report.from, report.to)}</dd></div>
    <div><dt>{t(locale, 'vercelUsage.gross')}</dt><dd>{moneyOrNative(report.totalCost, report.costUnit)}</dd></div>
  </dl>
  {#if report.creditBalance}
    {@const credit = report.creditBalance}
    <h3 class="section-heading">{t(locale, 'vercelUsage.credits')}</h3>
    <dl class="overview-facts">
      {#if credit.cadence}
        <div><dt>{t(locale, 'vercelUsage.cadence')}</dt><dd>{t(locale, cadences[credit.cadence])}</dd></div>
      {/if}
      <div><dt>{t(locale, 'vercelUsage.allocated')}</dt><dd>{moneyOrNative(credit.allocated, credit.currency)}</dd></div>
      <div><dt>{t(locale, 'vercelUsage.used')}</dt><dd>{moneyOrNative(credit.used, credit.currency)}</dd></div>
      <div><dt>{t(locale, 'usage.remaining')}</dt><dd>{moneyOrNative(credit.remaining, credit.currency)}</dd></div>
    </dl>
  {/if}
{/snippet}

{#snippet serviceTable(report: Display, heading: string)}
  {#if report.rows.length}
    {@const groups = Map.groupBy(report.rows, (row) => row.group)}
    <p class="panel-actions help">{t(locale, 'vercelUsage.zeroHelp')}</p>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby={heading} tabindex="0">
      <table>
        <thead><tr>
          <th scope="col">{t(locale, 'azureFocus.service')}</th>
          <th scope="col">{t(locale, 'vercelUsage.product')}</th>
          <th scope="col">{t(locale, 'providers.category')}</th>
          <th scope="col">{t(locale, 'providers.capabilityUsage')}</th>
          <th scope="col">{t(locale, 'vercelUsage.included')}</th>
          <th scope="col">{t(locale, 'vercelUsage.gross')}</th>
        </tr></thead>
        {#each groups as [group, rows] (group)}
          <tbody>
            {#if group !== null}
              <tr class="group-total">
                <th scope="rowgroup" colspan="5">
                  {#if report.view === 'breakdown' && /^\d{4}-\d{2}-\d{2}$/.test(group)}
                    <time datetime={group}>{formatCalendarDate(locale, group)}</time>
                  {:else if report.view === 'breakdown' && group === 'Unknown'}
                    {t(locale, 'common.unknown')}
                  {:else}
                    <bdi>{group}</bdi>
                  {/if}
                </th>
                <td class="numeric-value">{rows[0].groupTotal === null
                  ? t(locale, 'common.emptyValue') : moneyOrNative(rows[0].groupTotal, report.costUnit)}</td>
              </tr>
            {/if}
            {#each rows as row (row)}
              {#if row.service}
                {@const { service } = row}
                <tr>
                  <th scope="row"><bdi>{service.name}</bdi></th>
                  <td><bdi>{service.product}</bdi></td>
                  <td>{t(locale, categories[service.category])}</td>
                  <td class="numeric-value"><bdi>{formatDecimal(service.quantity)}{service.unit ? ' ' + service.unit : ''}</bdi></td>
                  <td>{t(locale, service.included ? 'vercelUsage.yes' : 'vercelUsage.no')}</td>
                  <td class="numeric-value">{moneyOrNative(service.cost, report.costUnit)}</td>
                </tr>
              {/if}
            {/each}
          </tbody>
        {/each}
      </table>
    </div>
  {:else}
    <p class="panel-empty">{t(locale, 'vercelUsage.emptyRows')}</p>
  {/if}
{/snippet}

<style>
  .upload-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr));
    gap: 1.5rem;
    padding: 1rem;
  }

  .guide { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: .6rem; min-inline-size: 0; }
  .guide ol { display: grid; grid-template-columns: minmax(0, 1fr); gap: .45rem; padding-inline-start: 1.2rem; margin: 0; }
  .guide pre {
    padding: .55rem;
    border: 1px solid var(--border);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    margin: .45rem 0;
  }
  .guide summary { cursor: pointer; width: fit-content; }
  .guide p, .help { color: var(--text-muted); font-size: .85rem; }
  .panel-actions { padding: .8rem 1rem; }
  .section-heading { padding: 0 1rem; }
  .undo { display: grid; justify-items: start; gap: .65rem; border-block-start: 1px solid var(--border); }
  .group-total { background: var(--surface); }
  .overview-facts dd { overflow-wrap: anywhere; }

  #vercel-usage-preview, #vercel-usage-history, #vercel-usage-batch { scroll-margin-block-start: 5rem; }
</style>
