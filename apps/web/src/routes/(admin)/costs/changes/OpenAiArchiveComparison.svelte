<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatCalendarDate, formatDateTime, formatNumber, t, type Locale } from '$lib/i18n';
  import { lookup } from '$lib/ui/measurements';
  import type { OpenAiArchivedCostChanges } from '$lib/server/openai-archive-comparison';
  import type { OpenAiCostArchiveSummary } from '$lib/server/openai-cost-archive';
  import type { PageProps } from './$types';

  let { locale, archiveComparison, options, period, connectionId, fullReportLink }: {
    locale: Locale;
    archiveComparison: OpenAiArchivedCostChanges | undefined;
    options: PageProps['data']['archiveOptions'];
    period: PageProps['data']['report']['period'];
    connectionId: string | null;
    fullReportLink: string;
  } = $props();

  let selected = $derived(options?.archives?.find(archive => archive.id === options?.selectedId)?.id ?? '');
  let previousSelected = $derived(options?.archives?.find(archive => archive.id === options?.previousSelectedId)?.id ?? '');

  const groupingLabels = {
    project_id: 'openaiCost.project',
    line_item: 'openaiCost.lineItem',
    api_source: 'openaiCost.apiSource',
    completion_window: 'openaiCost.completionWindow'
  } as const;
  const sourceLabels = { agents_api: 'openaiCost.agentsApi', unlabeled: 'openaiCost.unlabeledSource' } as const;
  const completionWindowHours = { '2h': 2, '8h': 8 } as const;

  function groupName(grouping: OpenAiCostArchiveSummary['grouping'], name: string) {
    if (grouping === 'api_source') {
      const label = lookup(sourceLabels, name);
      if (label) return t(locale, label);
    }
    if (grouping === 'completion_window') {
      if (name === 'unlabeled') return t(locale, 'openaiCost.unlabeledWindow');
      const hours = lookup(completionWindowHours, name);
      if (hours !== undefined) return formatNumber(locale, hours, { style: 'unit', unit: 'hour', unitDisplay: 'long' });
    }
    return name;
  }

  function archiveOption(summary: OpenAiCostArchiveSummary) {
    const start = formatCalendarDate(locale, summary.from);
    const range = summary.from === summary.to ? start : start + ' – ' + formatCalendarDate(locale, summary.to);
    const capture = formatDateTime(locale, 'UTC', summary.readAt);
    return [t(locale, groupingLabels[summary.grouping]), range, t(locale, 'openaiCost.retrieved', { when: capture })].join(' · ');
  }

  function amount(value: string, currency: string) {
    return formatAlertValue(locale, value, currency, 'money');
  }
</script>

{#snippet dates(days: string[])}
  <ul class="archive-dates">
    {#each days as date (date)}
      <li><time datetime={date}>{formatCalendarDate(locale, date)}</time></li>
    {/each}
  </ul>
{/snippet}

{#snippet archiveSource(summary: OpenAiCostArchiveSummary)}
  {#if connectionId}
    <p class="archive-source">
      <a href={'/connections/' + encodeURIComponent(connectionId) + '/openai-costs?' + new URLSearchParams({ archive: summary.id })}>
        {t(locale, 'openaiCost.archiveOpen')}
      </a>
    </p>
  {/if}
  <dl class="data-facts">
    <div>
      <dt>{t(locale, 'openaiCost.archiveCaptured')}</dt>
      <dd><time datetime={summary.readAt}>{formatDateTime(locale, 'UTC', summary.readAt)}</time></dd>
    </div>
    <div>
      <dt>{t(locale, 'costChanges.openAiArchiveRange')}</dt>
      <dd>
        <time datetime={summary.from}>{formatCalendarDate(locale, summary.from)}</time>
        {#if summary.from !== summary.to}
          <span aria-hidden="true"> – </span>
          <time datetime={summary.to}>{formatCalendarDate(locale, summary.to)}</time>
        {/if}
      </dd>
    </div>
    <div>
      <dt>{t(locale, 'openaiCost.grouping')}</dt>
      <dd>{t(locale, groupingLabels[summary.grouping])}</dd>
    </div>
    <div>
      <dt>{t(locale, 'openaiCost.archiveMatchedPairs')}</dt>
      <dd class="numeric-value">{formatNumber(locale, summary.matchedCount)}</dd>
    </div>
  </dl>
{/snippet}

<section class="panel" aria-labelledby="openai-archive-comparison-title" data-openai-archive-comparison={archiveComparison?.state}>
  <header class="panel-heading">
    <div>
      <h2 id="openai-archive-comparison-title">{t(locale, 'costChanges.openAiArchiveTitle')}</h2>
      <p>{t(locale, 'costChanges.openAiArchiveMethod')}</p>
    </div>
    {#if archiveComparison || options?.selectedId}
      <a href={fullReportLink}>{t(locale, 'common.clear')}</a>
    {/if}
  </header>

  {#if options?.archives?.length}
    <form class="filter-bar archive-picker" action="/costs/changes" method="GET" aria-labelledby="openai-archive-comparison-title">
      <input type="hidden" name="provider" value="openai" />
      <input type="hidden" name="period" value={period} />
      <input type="hidden" name="connectionId" value={options.connectionId} />
      <label class="field">
        <span>{t(locale, 'costChanges.openAiArchiveCurrent')}</span>
        <select name="openAiArchiveId" bind:value={selected} required>
          <option value="" disabled>{t(locale, 'costChanges.openAiArchiveChoose')}</option>
          {#each options.archives as archive (archive.id)}
            <option value={archive.id} disabled={archive.id === previousSelected}>{archiveOption(archive)}</option>
          {/each}
        </select>
      </label>
      <label class="field">
        <span>{t(locale, 'costChanges.openAiArchivePrevious')}</span>
        <select name="openAiPreviousArchiveId" bind:value={previousSelected} aria-describedby="openai-archive-grouping-help">
          <option value="">{t(locale, 'costChanges.openAiArchiveSame')}</option>
          {#each options.archives as archive (archive.id)}
            <option value={archive.id} disabled={archive.id === selected}>{archiveOption(archive)}</option>
          {/each}
        </select>
      </label>
      <button class="button button-secondary" type="submit">{t(locale, 'costChanges.openAiArchiveCompare')}</button>
    </form>
    {#if archiveComparison?.state !== 'different_grouping'}
      <p id="openai-archive-grouping-help" class="panel-note">{t(locale, 'costChanges.openAiArchiveGroupingHelp')}</p>
    {/if}
  {:else if options?.archives === null}
    <p class="panel-empty" role="status">{t(locale, 'common.unavailable')}</p>
  {:else if options}
    <p class="panel-empty">{t(locale, 'openaiCost.archiveEmpty')}</p>
  {/if}

  {#if archiveComparison?.state === 'ready'}
    {@const { summary, previousSummary, series } = archiveComparison}
    {#if previousSummary}
      <div class="archive-sources">
        <div data-openai-archive-source="current">
          <h3>{t(locale, 'costChanges.current')}</h3>
          {@render archiveSource(summary)}
        </div>
        <div data-openai-archive-source="previous">
          <h3>{t(locale, 'costChanges.previous')}</h3>
          {@render archiveSource(previousSummary)}
        </div>
      </div>
    {:else}
      {@render archiveSource(summary)}
    {/if}

    {#each series as entry (entry.currency)}
      {@const { currency } = entry}
      {@const headingId = 'openai-archive-comparison-' + currency}
      <section class="archive-currency" aria-labelledby={headingId} data-openai-archive-currency={currency} data-openai-archive-series={entry.state}>
        <h3 id={headingId}>{currency}</h3>
        {#if entry.state === 'incomplete'}
          <p class="panel-note" role="status">{t(locale, 'costChanges.openAiArchiveIncomplete')}</p>
          <dl class="data-facts">
            {#if entry.missingDates.length}
              <div>
                <dt>{t(locale, 'costChanges.openAiArchiveMissingDates')}</dt>
                <dd>{@render dates(entry.missingDates)}</dd>
              </div>
            {/if}
            {#if entry.changedDates.length}
              <div>
                <dt>{t(locale, 'costChanges.openAiArchiveChangedDates')}</dt>
                <dd>{@render dates(entry.changedDates)}</dd>
              </div>
            {/if}
          </dl>
        {:else}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
          <div class="table-scroll" role="region" aria-labelledby={'openai-archive-comparison-title ' + headingId} tabindex="0">
            <table aria-labelledby={'openai-archive-comparison-title ' + headingId}>
              <thead>
                <tr>
                  <th scope="col">{t(locale, groupingLabels[summary.grouping])}</th>
                  <th scope="col" class="numeric-value">{t(locale, 'costChanges.current')}</th>
                  <th scope="col" class="numeric-value">{t(locale, 'costChanges.previous')}</th>
                  <th scope="col" class="numeric-value">{t(locale, 'metric.delta')}</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">{t(locale, 'costChanges.openAiArchiveLedgerTotal')}</th>
                  <td class="numeric-value">{amount(entry.current, currency)}</td>
                  <td class="numeric-value">{amount(entry.previous, currency)}</td>
                  <td class="numeric-value">{amount(entry.delta, currency)}</td>
                </tr>
                {#each entry.groups as group (group.name)}
                  <tr>
                    <th scope="row" class="archive-group-name"><bdi>{groupName(summary.grouping, group.name)}</bdi></th>
                    <td class="numeric-value">{amount(group.current, currency)}</td>
                    <td class="numeric-value">{amount(group.previous, currency)}</td>
                    <td class="numeric-value">{amount(group.delta, currency)}</td>
                  </tr>
                {/each}
                {#if entry.other !== null}
                  <tr>
                    <th scope="row" colspan="3">{t(locale, 'openaiCost.comparisonOther')}</th>
                    <td class="numeric-value">{amount(entry.other, currency)}</td>
                  </tr>
                {/if}
                {#if entry.residual !== '0'}
                  <tr>
                    <th scope="row" colspan="3">{t(locale, 'costChanges.residual')}</th>
                    <td class="numeric-value">{amount(entry.residual, currency)}</td>
                  </tr>
                {/if}
              </tbody>
            </table>
          </div>
        {/if}
      </section>
    {:else}
      <p class="panel-empty" role="status">{t(locale, 'costChanges.openAiArchiveUnavailable')}</p>
    {/each}
  {:else if archiveComparison?.state === 'different_grouping'}
    <p id="openai-archive-grouping-help" class="panel-empty" role="status">{t(locale, 'costChanges.openAiArchiveDifferentGrouping')}</p>
  {:else if archiveComparison}
    <p class="panel-empty" role="status">
      {t(locale, archiveComparison.state === 'too_many' ? 'costChanges.tooMany' : 'costChanges.openAiArchiveUnavailable')}
    </p>
  {/if}
</section>

<style>
  .archive-picker > .field {
    flex: 1 1 22rem;
    min-inline-size: 0;
  }

  .archive-picker select {
    inline-size: 100%;
  }

  .archive-source {
    padding: 0.65rem 1.15rem 0;
  }

  .archive-sources {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 22rem), 1fr));
  }

  .archive-sources h3 {
    padding: 0.65rem 1.15rem 0;
  }

  .archive-currency {
    border-block-start: 1px solid var(--border);
  }

  .archive-currency h3 {
    padding: 1rem 1.15rem;
  }

  .archive-dates {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 0.35rem 0.65rem;
    margin: 0;
    padding-inline-start: 0;
    list-style: none;
  }

  .archive-dates time {
    white-space: nowrap;
  }

  .archive-group-name {
    overflow-wrap: anywhere;
  }
</style>
