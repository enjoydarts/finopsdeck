<script lang="ts">
  import { formatCalendarDate,formatDateTime,formatMoney,t } from '$lib/i18n';
  import { providerText } from '$lib/providers';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import FixedContractFields from '$lib/ui/FixedContractFields.svelte';
  import type { PageProps } from './$types';

  let { data,form }: PageProps = $props();
  let locale = $derived(data.locale);
  let renewalQuery = $derived(data.renewalOn ? '&renewalOn=' + encodeURIComponent(data.renewalOn) : '');
  const linkStates = {
    paid:'contracts.billed', changed:'contracts.review', missing:'contracts.review', unlinked:'contracts.unlinked'
  } as const;
  let selectedLink = $derived(data.links.find(item => item.renewalOn === data.renewalOn && item.status !== 'unlinked'));
  let payer = $derived(data.connections.find(item => item.id === data.contract.connectionId));
  let project = $derived(data.projects.find(item => item.id === data.contract.projectId));
  const displayMetric = (id: string) => data.providerId ? providerText(locale,data.providerId,id) : id;
</script>

<svelte:head><title>{data.contract.name} · {t(locale,'brand.name')}</title></svelte:head>
<header class="page-header">
  <div>
    <a href="/costs/contracts">{t(locale,'contracts.title')}</a>
    <h1>{data.contract.name}</h1>
    {#if data.contract.archivedAt}<p class="page-description">{t(locale,'contracts.archived')}</p>{/if}
  </div>
  {#if data.contract.url}<a href={data.contract.url} rel="noreferrer" class="button button-secondary">{t(locale,'contracts.url')}</a>{/if}
</header>
<FormFeedback {locale} feedback={form} />

<section class="panel" aria-labelledby="contract-summary">
  <header class="panel-heading"><h2 id="contract-summary">{t(locale,'common.details')}</h2></header>
  <dl class="split-grid">
    <div><dt>{t(locale,'contracts.cycleAmount')}</dt><dd>{formatMoney(locale,data.contract.currency,data.quote.quoted.amount)} ·
      {t(locale,data.contract.cadence === 'monthly' ? 'contracts.monthly' : 'contracts.yearly')}</dd></div>
    <div><dt>{t(locale,'contracts.monthlyEquivalent')}</dt><dd>{formatMoney(locale,data.contract.currency,data.quote.monthlyEquivalent.amount)}</dd></div>
    <div><dt>{t(locale,'contracts.scheduled')}</dt><dd>{data.quote.payable
      ? formatMoney(locale,data.contract.currency,data.quote.payable.amount) : t(locale,'contracts.taxUnknown')}</dd></div>
    <div><dt>{t(locale,'contracts.nextRenewal')}</dt><dd>{data.nextRenewalOn ? formatCalendarDate(locale,data.nextRenewalOn) : t(locale,'common.emptyValue')}</dd></div>
    <div><dt>{t(locale,'common.connection')}</dt><dd>
      {#if payer}<a href={'/connections/' + encodeURIComponent(payer.id)}>{payer.label}</a>
      {:else}{t(locale,data.contract.billingMode === 'manual' ? 'contracts.manual' : 'contracts.payerMissing')}{/if}
    </dd></div>
    <div><dt>{t(locale,'projects.project')}</dt><dd>{project?.name ?? t(locale,'projects.unassigned')}</dd></div>
  </dl>
</section>

{#if data.contract.billingMode === 'connection'}
  <section class="panel form-panel" aria-labelledby="contract-match">
    <header class="panel-heading"><h2 id="contract-match">{t(locale,'contracts.reconcile')}</h2></header>
    {#if data.contract.connectionId && !data.contract.archivedAt}
      <p class="panel-note">{t(locale,'contracts.reconcileHelp')}</p>
    {/if}
    {#if data.contract.connectionId || data.links.length}
      <form class="filter-bar" method="GET" aria-label={t(locale,'common.filters')}>
        <label class="field"><span>{t(locale,'contracts.renewalOn')}</span>
          <input type="date" name="renewalOn" value={data.renewalOn ?? ''} required />
        </label>
        <button type="submit" class="button button-secondary">{t(locale,'common.apply')}</button>
      </form>
    {/if}
    {#if data.contract.connectionId && !data.contract.archivedAt}
      {#if data.renewalOn && !selectedLink}
        {#if data.eligible.length}
          <form class="stack-form" method="POST" action={'?/link' + renewalQuery}>
            <input type="hidden" name="revision" value={data.contract.revision} />
            <input type="hidden" name="renewalOn" value={data.renewalOn} />
            <label class="field"><span>{t(locale,'contracts.invoiceEntry')}</span>
              <select name="match" required>
                {#each data.eligible as row (row.sourceRecordKey)}
                  <option value={JSON.stringify([row.sourceRecordKey,row.evidence])}>{displayMetric(row.metricId)} · {formatMoney(locale,row.currency,row.amount)} · {row.sourceRecordKey.slice(0,160)}</option>
                {/each}
              </select>
            </label>
            <div><button type="submit" class="button button-primary">{t(locale,'contracts.linkInvoice')}</button></div>
          </form>
        {:else}
          <p class="panel-note">{t(locale,'contracts.noMatches')}</p>
        {/if}
      {/if}
    {:else if !data.contract.connectionId}
      <p class="panel-note">{t(locale,'contracts.payerMissing')}</p>
    {/if}
    {#if data.links.length}
      <ul class="record-list">
        {#each data.links as item (item.id)}
          <li>
            <div>
              <span class="record-name">{formatCalendarDate(locale,item.renewalOn)} · {t(locale,linkStates[item.status])}</span>
              <p class="table-secondary">{displayMetric(item.metricId)} · {formatMoney(locale,item.currency,item.amount)} ·
                {formatDateTime(locale,data.settings.timeZone,item.observedAt)}</p>
            </div>
            {#if item.status !== 'unlinked'}
              <form method="POST" action={'?/unlink' + renewalQuery}>
                <input type="hidden" name="revision" value={data.contract.revision} />
                <input type="hidden" name="linkId" value={item.id} />
                <button type="submit" class="button button-secondary button-compact">{t(locale,'contracts.unlink')}</button>
              </form>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </section>
{/if}

{#if !data.contract.archivedAt}
  <section class="panel form-panel" aria-labelledby="contract-edit">
    <h2 id="contract-edit">{t(locale,'contracts.edit')}</h2>
    <form class="stack-form" method="POST" action={'?/save' + renewalQuery}>
      <input type="hidden" name="revision" value={data.contract.revision} />
      <FixedContractFields {locale} currentCurrency={data.settings.displayCurrency}
        value={form && 'input' in form ? form.input : data.contract} projects={data.projects} connections={data.connections} />
      <div><button type="submit" class="button button-primary">{t(locale,'common.save')}</button></div>
    </form>
  </section>
  <section class="panel form-panel" aria-labelledby="contract-archive">
    <h2 id="contract-archive">{t(locale,'contracts.archive')}</h2>
    <p class="panel-note">{t(locale,'contracts.archiveHelp')}</p>
    <form method="POST" action={'?/archive' + renewalQuery}>
      <input type="hidden" name="revision" value={data.contract.revision} />
      <button type="submit" class="button button-secondary">{t(locale,'contracts.archive')}</button>
    </form>
  </section>
{/if}
