<script lang="ts">
  import { enhance } from '$app/forms';
  import { formatAlertValue } from '$lib/alert-values';
  import { formatCalendarDate,formatDateTime,formatMoney,formatNumber,t } from '$lib/i18n';
  import { providerText } from '$lib/providers';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import FixedContractFields from '$lib/ui/FixedContractFields.svelte';
  import type { PageProps } from './$types';

  let { data,form }: PageProps = $props();
  let locale = $derived(data.locale);
  let renewalQuery = $derived(data.renewalOn ? '&renewalOn=' + encodeURIComponent(data.renewalOn) : '');
  const linkStates = {
    paid:'contracts.billed', recorded:'contracts.billed', changed:'contracts.review', missing:'contracts.review', unlinked:'contracts.unlinked'
  } as const;
  const cloudflareInvoiceGuide = 'https://developers.cloudflare.com/billing/manage/invoices/';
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
        {#if data.canRecordCloudflareInvoice}
          <form class="stack-form cloudflare-invoice-form" method="POST" action={'?/recordCloudflareInvoice' + renewalQuery}
            aria-labelledby="cloudflare-invoice-heading" use:enhance data-cloudflare-fixed-invoice-form>
            <input type="hidden" name="revision" value={data.contract.revision} />
            <input type="hidden" name="renewalOn" value={data.renewalOn} />
            <input type="hidden" name="connectionGeneration" value={data.cloudflareInvoiceGeneration} />
            <div class="cloudflare-invoice-intro">
              <h3 id="cloudflare-invoice-heading">{t(locale,'cloudflareFixedInvoice.title')}</h3>
              <p>{t(locale,'cloudflareFixedInvoice.downloadHelp')}</p>
              <p>{t(locale,'cloudflareFixedInvoice.feeHelp')}</p>
              <a href={cloudflareInvoiceGuide}>{t(locale,'common.docs')}</a>
            </div>
            <div class="cloudflare-invoice-fields">
              <label class="field">
                <span>{t(locale,'cloudflareFixedInvoice.number')}</span>
                <input name="invoiceNumber" type="text" maxlength="80" spellcheck={false} autocomplete="off"
                  pattern={'[A-Za-z0-9][A-Za-z0-9_\\-]{0,79}'} required />
                <small>{t(locale,'cloudflareFixedInvoice.numberHelp')}</small>
              </label>
              <label class="field">
                <span>{t(locale,'cloudflareFixedInvoice.line')}</span>
                <input name="lineNumber" type="text" inputmode="numeric" pattern={'[1-9][0-9]{0,4}'} maxlength="5" required />
                <small>{t(locale,'cloudflareFixedInvoice.lineHelp')}</small>
              </label>
              <label class="field">
                <span>{t(locale,'invoiceImport.issuedOn')}</span>
                <input name="issuedOn" type="date" required />
              </label>
              <label class="field">
                <span>{t(locale,'cloudflareFixedInvoice.serviceStart')}</span>
                <input name="serviceStart" type="date" min={data.renewalOn} max={data.renewalOn} required />
              </label>
              <label class="field">
                <span>{t(locale,'cloudflareFixedInvoice.serviceEnd')}</span>
                <input name="serviceEnd" type="date" min={data.renewalOn} required />
              </label>
              <label class="field">
                <span>{t(locale,'common.currency')}</span>
                <input name="currency" type="text" maxlength="3" pattern={'[A-Z]{3}'} autocapitalize="characters"
                  spellcheck={false} autocomplete="off" required />
                <small>{t(locale,'cloudflareFixedInvoice.currencyHelp')}</small>
              </label>
              <label class="field">
                <span>{t(locale,'cloudflareFixedInvoice.gross')}</span>
                <input name="amount" type="text" inputmode="decimal" maxlength="256" pattern="[0-9]+([.][0-9]+)?" required />
                <small>{t(locale,'cloudflareFixedInvoice.grossHelp')}</small>
              </label>
            </div>
            <label class="invoice-attestation">
              <input name="attested" type="checkbox" value="yes" required />
              <span>{t(locale,'cloudflareFixedInvoice.attest')}</span>
            </label>
            <div><button type="submit" class="button button-primary">{t(locale,'cloudflareFixedInvoice.record')}</button></div>
          </form>
        {:else if data.eligible.length}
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
          {@const recorded = item.sourceType === 'manual_invoice'}
          <li data-cloudflare-recorded-invoice={recorded ? '' : undefined}>
            <div>
              <span class="record-name">{formatCalendarDate(locale,item.renewalOn)} · {t(locale,linkStates[item.status])}</span>
              {#if recorded}
                <p class="table-secondary">{t(locale,'cloudflareFixedInvoice.recorded')} ·
                  {formatAlertValue(locale,item.amount,item.currency,'money')}
                </p>
                <p class="table-secondary recorded-invoice-details">
                  {#if item.invoiceNumber}{t(locale,'cloudflareFixedInvoice.number')} <bdi>{item.invoiceNumber}</bdi>{/if}
                  {#if item.invoiceLine != null} · {t(locale,'cloudflareFixedInvoice.line')} {formatNumber(locale,item.invoiceLine)}{/if}
                  {#if item.invoiceIssuedOn} · {t(locale,'invoiceImport.issuedOn')}
                    <time datetime={item.invoiceIssuedOn}>{formatCalendarDate(locale,item.invoiceIssuedOn)}</time>
                  {/if}
                </p>
                {#if item.invoiceServiceStart && item.invoiceServiceEnd}
                  <p class="table-secondary">{t(locale,'common.period')} ·
                    <time datetime={item.invoiceServiceStart}>{formatCalendarDate(locale,item.invoiceServiceStart)}</time> –
                    <time datetime={item.invoiceServiceEnd}>{formatCalendarDate(locale,item.invoiceServiceEnd)}</time>
                  </p>
                {/if}
                {#if item.status === 'changed' || item.status === 'missing'}
                  <p class="table-secondary">{t(locale,'cloudflareFixedInvoice.reviewHelp')}</p>
                {/if}
              {:else}
                <p class="table-secondary">{displayMetric(item.metricId)} · {formatMoney(locale,item.currency,item.amount)} ·
                  {formatDateTime(locale,data.settings.timeZone,item.observedAt)}</p>
              {/if}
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

<style>
  .cloudflare-invoice-form {
    padding-block: 0.75rem 1rem;
  }

  .cloudflare-invoice-intro {
    display: grid;
    justify-items: start;
    gap: 0.5rem;
  }

  .cloudflare-invoice-intro p {
    color: var(--muted);
    font-size: 0.85rem;
  }

  .cloudflare-invoice-fields {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr));
    align-items: start;
    gap: 0.75rem;
  }

  .invoice-attestation {
    display: grid;
    grid-template-columns: auto 1fr;
    align-items: start;
    gap: 0.5rem;
    min-block-size: 44px;
  }

  .invoice-attestation input {
    margin-block-start: 0.2rem;
  }

  .recorded-invoice-details {
    overflow-wrap: anywhere;
  }
</style>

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
