<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatCalendarDate,formatMoney,formatNumber,t } from '$lib/i18n';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import FixedContractFields from '$lib/ui/FixedContractFields.svelte';
  import type { PageProps } from './$types';

  let { data,form }: PageProps = $props();
  let locale = $derived(data.locale);
  const registrarDraft = $derived(form && 'registrarDraft' in form ? form.registrarDraft : undefined);
  const scheduleTimeZone = 'UTC';
  let month = $derived(new Intl.DateTimeFormat(locale,{year:'numeric',month:'long',timeZone:scheduleTimeZone})
    .format(new Date(data.forecast.periodStart)));
  const statuses = {
    scheduled:'contracts.scheduled', billed:'contracts.billed', review:'contracts.review',
    unknown_tax:'contracts.taxUnknown', payer_missing:'contracts.payerMissing'
  } as const;
  const contractHref = (id: string) => '/costs/contracts/' + encodeURIComponent(id);
  const paymentPageHref = (page: number) => '?payments=' + page + '&page=' + data.page + '#contract-cash';
  const contractsPageHref = (page: number) => '?page=' + page + '&payments=' + data.paymentPage + '#contract-list';
</script>

<svelte:head><title>{t(locale,'contracts.title')} · {t(locale,'brand.name')}</title></svelte:head>
<header class="page-header">
  <div>
    <h1>{t(locale,'contracts.title')}</h1>
    <p class="page-description">{t(locale,'contracts.description')}</p>
  </div>
  <a class="button button-primary" href="#create-contract">{t(locale,'contracts.create')}</a>
</header>
<FormFeedback {locale} feedback={form && ('error' in form || 'success' in form) ? form : null} />

<section class="panel" aria-labelledby="contract-cash">
  <header class="panel-heading">
    <div>
      <h2 id="contract-cash">{t(locale,'contracts.cashSchedule')}</h2>
      <p>{month} · {scheduleTimeZone}</p>
    </div>
  </header>
  {#if data.forecast.truncated}
    <p class="panel-empty">{t(locale,'contracts.truncated')}</p>
  {:else if data.forecast.totals.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby="contract-cash" tabindex="0">
      <table>
        <thead><tr>
          <th scope="col">{t(locale,'common.currency')}</th>
          <th scope="col">{t(locale,'contracts.scheduled')}</th>
          <th scope="col">{t(locale,'contracts.billed')}</th>
          <th scope="col">{t(locale,'contracts.review')}</th>
        </tr></thead>
        <tbody>
          {#each data.forecast.totals as item (item.currency)}
            <tr>
              <th scope="row">{item.currency}</th>
              <td>{formatMoney(locale,item.currency,item.scheduled.amount)}</td>
              <td>
                {#if item.recordedInvoiceBilled}
                  {formatAlertValue(locale,item.billed.amount,item.currency,'money')}
                  <span class="table-secondary" data-cloudflare-recorded-invoice-billed={item.recordedInvoiceBilled.amount}>
                    {t(locale,'cloudflareFixedInvoice.included',{
                      amount:formatAlertValue(locale,item.recordedInvoiceBilled.amount,item.currency,'money')
                    })}
                  </span>
                {:else}
                  {formatMoney(locale,item.currency,item.billed.amount)}
                {/if}
              </td>
              <td>{formatNumber(locale,item.unresolved)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    <ul class="record-list">
      {#each data.forecast.rows as row (row.contractId + '/' + row.renewalOn)}
        <li>
          <div>
            <a href={contractHref(row.contractId) + '?renewalOn=' + row.renewalOn}>{row.contractName}</a>
            <p class="table-secondary">{formatCalendarDate(locale,row.renewalOn)} · {t(locale,statuses[row.state])}
              {#if row.recordedInvoice} · {t(locale,'cloudflareFixedInvoice.recorded')}{/if}
            </p>
          </div>
          <span>
            {#if row.payable}
              {row.recordedInvoice ? formatAlertValue(locale,row.payable.amount,row.payable.currency,'money')
                : formatMoney(locale,row.payable.currency,row.payable.amount)}
            {:else}{t(locale,'common.unknown')}{/if}
          </span>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="panel-empty">{t(locale,'contracts.noRenewals')}</p>
  {/if}
  {#if data.paymentPage > 1 || data.hasMorePayments}
    <div class="action-row">
      {#if data.paymentPage > 1}<a class="button button-secondary" href={paymentPageHref(data.paymentPage-1)}>{t(locale,'projects.previous')}</a>{/if}
      {#if data.hasMorePayments}<a class="button button-secondary" href={paymentPageHref(data.paymentPage+1)}>{t(locale,'projects.next')}</a>{/if}
    </div>
  {/if}
</section>

<section class="panel" aria-labelledby="contract-list">
  <header class="panel-heading"><h2 id="contract-list">{t(locale,'contracts.title')}</h2></header>
  {#if data.contracts.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby="contract-list" tabindex="0">
      <table>
        <thead><tr>
          <th scope="col">{t(locale,'common.name')}</th>
          <th scope="col">{t(locale,'contracts.cycleAmount')}</th>
          <th scope="col">{t(locale,'contracts.monthlyEquivalent')}</th>
          <th scope="col">{t(locale,'contracts.nextRenewal')}</th>
        </tr></thead>
        <tbody>
          {#each data.contracts as contract (contract.id)}
            <tr>
              <th scope="row">
                <a href={contractHref(contract.id)}>{contract.name}</a>
                {#if contract.archivedAt}<span class="table-secondary">{t(locale,'contracts.archived')}</span>{/if}
              </th>
              <td>{formatMoney(locale,contract.currency,contract.amount)} · {t(locale,contract.cadence === 'monthly' ? 'contracts.monthly' : 'contracts.yearly')}</td>
              <td>
                {formatMoney(locale,contract.currency,contract.quote.monthlyEquivalent.amount)}
                {#if !contract.quote.payable}<span class="table-secondary">{t(locale,'contracts.taxUnknown')}</span>{/if}
              </td>
              <td>{contract.nextRenewalOn ? formatCalendarDate(locale,contract.nextRenewalOn) : t(locale,'common.emptyValue')}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <p class="panel-empty">{t(locale,'contracts.empty')}</p>
  {/if}
  {#if data.page > 1 || data.hasNext}
    <div class="action-row">
      {#if data.page > 1}<a class="button button-secondary" href={contractsPageHref(data.page-1)}>{t(locale,'projects.previous')}</a>{/if}
      {#if data.hasNext}<a class="button button-secondary" href={contractsPageHref(data.page+1)}>{t(locale,'projects.next')}</a>{/if}
    </div>
  {/if}
</section>

<div class="split-grid">
  <section class="panel form-panel" id="create-contract" aria-labelledby="contract-create-title">
    <h2 id="contract-create-title">{t(locale,'contracts.create')}</h2>
    <form class="stack-form" method="POST" action="?/create">
      {#if registrarDraft}
        <p>{t(locale,'cloudflareBilling.registrarDomain')} · <bdi>{registrarDraft.domainName}</bdi></p>
        <p>{t(locale,'cloudflareBilling.registrarContractDraft')}</p>
      {/if}
      <FixedContractFields {locale} currentCurrency={data.settings.displayCurrency}
        connections={data.connections} projects={data.projects}
        value={(form && 'input' in form ? form.input : undefined) ?? registrarDraft ??
          {startsOn:data.today,firstRenewalOn:data.today}} />
      <div><button class="button button-primary" type="submit">{t(locale,'contracts.create')}</button></div>
    </form>
  </section>
  <section class="panel form-panel" aria-labelledby="contract-reminder-heading">
    <h2 id="contract-reminder-heading">{t(locale,'contracts.renewalReminder')}</h2>
    <form class="stack-form" method="POST" action="?/reminders">
      <p>{t(locale,'contracts.reminderHelp')}</p>
      <label><input name="enabled" type="checkbox" checked={data.reminders.enabled} /> {t(locale,'notifications.enable')}</label>
      <div><button class="button button-secondary" type="submit">{t(locale,'common.save')}</button></div>
    </form>
    <a href="/alerts/channels">{t(locale,'notifications.title')}</a>
  </section>
</div>

<style>
  #create-contract {
    scroll-margin-block-start: calc(var(--topbar-height, 56px) + 1rem);
  }
</style>
