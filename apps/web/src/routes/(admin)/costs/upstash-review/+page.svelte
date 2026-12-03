<script lang="ts">
  import { formatCalendarDate, formatMoney, t } from '$lib/i18n';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  let locale = $derived(data.locale);
</script>

<svelte:head><title>{t(locale,'upstashReview.title')}</title></svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href="/dashboards/upstash">{t(locale,'nav.providerDashboards')}</a>
    <h1>{t(locale,'upstashReview.title')}</h1>
    <p class="page-description">{t(locale,'upstashReview.description')}</p>
  </div>
</header>

{#if data.choices.length}
  <section class="panel">
    <form method="GET" class="filter-bar" aria-label={t(locale,'upstashReview.title')}>
      <label class="field">
        <span>{t(locale,'common.connection')}</span>
        <select name="connectionId" required value={data.selected}>
          <option value="">{t(locale,'upstashReview.selectConnection')}</option>
          {#each data.choices as choice (choice.id)}
            <option value={choice.id}>{choice.label} · {choice.id.slice(0,8)}</option>
          {/each}
        </select>
      </label>
      <button class="button button-primary" type="submit">{t(locale,'common.apply')}</button>
    </form>
    {#if data.invalidSelection}<p role="status">{t(locale,'upstashReview.selectConnection')}</p>{/if}
  </section>
{:else}
  <p class="panel">{t(locale,'upstashReview.noConnection')}</p>
{/if}

{#if data.report}
  <section class="panel" aria-labelledby="upstash-review-evidence">
    <h2 id="upstash-review-evidence">{t(locale,'upstashReview.candidates')}</h2>
    <p>{t(locale,'upstashReview.dates',{
      from:formatCalendarDate(locale,data.report.from),to:formatCalendarDate(locale,data.report.to)
    })}</p>
    {#if data.report.state === 'too_many'}
      <p role="status">{t(locale,'upstashReview.tooMany')}</p>
    {:else if data.report.candidates.length}
      <ul class="record-list">
        {#each data.report.candidates as item (item.resourceId)}
          {@const href = '/dashboards/upstash?' + new URLSearchParams({
            connection:data.selected,resource:item.resourceId,section:item.service
          })}
          <li data-upstash-review-resource={item.resourceId}>
            <a href={href} class="record-name" data-sveltekit-preload-data="false">{item.name}</a>
            <span class="table-secondary">{t(locale,item.service==='vector'?'providerDashboard.upstashVector':'providerDashboard.upstashSearch')}</span>
            <dl>
              <dt>{t(locale,'upstashReview.reportedCost')}</dt>
              <dd>{formatMoney(locale,'USD',item.amount)}</dd>
            </dl>
          </li>
        {/each}
      </ul>
    {:else}
      <p role="status">{t(locale,'upstashReview.noCandidates')}</p>
    {/if}
  </section>
{/if}
