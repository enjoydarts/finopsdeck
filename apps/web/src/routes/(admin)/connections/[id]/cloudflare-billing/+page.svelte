<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatMoney, formatNumber, t, type PlainMessageKey } from '$lib/i18n';
  import CloudflareNativeCycleForecast from '$lib/ui/CloudflareNativeCycleForecast.svelte';
  import { collectionError, lookup } from '$lib/ui/measurements';
  import type { CloudflareR2BillingReview } from '../../../../../../../../packages/providers/cloudflare/r2-billing-review.ts';
  import { cloudflareR2PublicAllowances } from '../../../../../../../../packages/providers/cloudflare/r2-public-allowances.ts';
  import type { CloudflareZoneSubscription } from '../../../../../../../../packages/providers/cloudflare/zone-subscriptions.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const billableUsageReference = 'https://developers.cloudflare.com/billing/manage/billable-usage/';
  const sources = {
    unpaid: {
      label: 'cloudflareBilling.unpaid',
      empty: 'cloudflareBilling.noUnpaid',
      reference: 'https://developers.cloudflare.com/api/resources/billing/subresources/unpaid_invoice/methods/get/'
    },
    subscriptions: {
      label: 'cloudflareBilling.subscriptions',
      empty: 'cloudflareBilling.noSubscriptions',
      reference: 'https://developers.cloudflare.com/api/resources/accounts/subresources/subscriptions/methods/get/'
    },
    history: {
      label: 'cloudflareBilling.history',
      empty: 'cloudflareBilling.noHistory',
      reference: 'https://developers.cloudflare.com/api/resources/billing/subresources/history/methods/list/'
    },
    credits: {
      label: 'cloudflareBilling.credits',
      empty: 'cloudflareBilling.noCreditRecord',
      reference: 'https://developers.cloudflare.com/api/resources/billing/subresources/credits/methods/get/'
    },
    r2: {
      label: 'cloudflareBilling.r2',
      reference: billableUsageReference
    },
    cycle: {
      label: 'cloudflareNativeCycle.title',
      reference: billableUsageReference
    },
    cycleOutcome: {
      label: 'cloudflareNativeCycle.outcomeSource',
      reference: billableUsageReference
    },
    registrar: {
      label: 'cloudflareBilling.registrar',
      empty: 'cloudflareBilling.noRegistrarDomains',
      reference: 'https://developers.cloudflare.com/api/resources/registrar/subresources/registrations/methods/list/'
    },
    zones: {
      label: 'cloudflareBilling.zones',
      empty: 'cloudflareBilling.noZones',
      reference: 'https://developers.cloudflare.com/api/resources/zones/methods/list/'
    }
  } as const;
  const zoneSubscriptionReference = 'https://developers.cloudflare.com/api/resources/zones/subresources/subscriptions/methods/get/';
  const accountSubscriptionReference = 'https://developers.cloudflare.com/api/resources/accounts/subresources/subscriptions/methods/get_by_identifier/';
  const r2PricingReference = 'https://developers.cloudflare.com/r2/pricing/#free-tier';
  const r2Meters = [
    { id: 'storage', label: 'cloudflareBilling.r2Storage' },
    { id: 'class_a', label: 'cloudflareBilling.r2ClassA' },
    { id: 'class_b', label: 'cloudflareBilling.r2ClassB' }
  ] as const;
  const r2UnavailableStates = {
    notCovered: 'cloudflareBilling.r2NotCovered',
    noCurrentSubscription: 'cloudflareBilling.r2NoCurrentSubscription',
    multipleCurrentSubscriptions: 'cloudflareBilling.r2MultipleCurrentSubscriptions',
    noMeteredPeriod: 'cloudflareBilling.r2NoMeteredPeriod',
    ambiguousMeteredPeriod: 'cloudflareBilling.r2AmbiguousMeteredPeriod'
  } as const satisfies Record<Exclude<CloudflareR2BillingReview['state'], 'ready'>, PlainMessageKey>;
  const subscriptionStates = {
    Trial: 'cloudflareBilling.stateTrial',
    Provisioned: 'cloudflareBilling.stateProvisioned',
    Paid: 'cloudflareBilling.statePaid',
    AwaitingPayment: 'cloudflareBilling.stateAwaitingPayment',
    Cancelled: 'cloudflareBilling.stateCancelled',
    Failed: 'cloudflareBilling.stateFailed',
    Expired: 'cloudflareBilling.stateExpired'
  } as const;
  const registrarStatuses = {
    active: 'cloudflareBilling.registrarStatusActive',
    registration_pending: 'cloudflareBilling.registrarStatusRegistrationPending',
    transfer_pending: 'cloudflareBilling.registrarStatusTransferPending',
    expired: 'cloudflareBilling.registrarStatusExpired',
    suspended: 'cloudflareBilling.registrarStatusSuspended',
    redemption_period: 'cloudflareBilling.registrarStatusRedemptionPeriod',
    pending_delete: 'cloudflareBilling.registrarStatusPendingDelete'
  } as const;
  const billingFrequencies = {
    weekly: 'scheduledReports.weekly',
    monthly: 'contracts.monthly',
    quarterly: 'vercelUsage.cadenceQuarter',
    yearly: 'contracts.yearly',
    'not-applicable': 'cloudflareBilling.zoneNotApplicable'
  } as const;
  const zoneStatuses = {
    initializing: 'cloudflareBilling.zoneStatusInitializing',
    pending: 'cloudflareBilling.zoneStatusPending',
    active: 'cloudflareBilling.registrarStatusActive',
    moved: 'cloudflareBilling.zoneStatusMoved'
  } as const;
  const zoneTypes = {
    full: 'cloudflareBilling.zoneTypeFull',
    partial: 'cloudflareBilling.zoneTypePartial',
    secondary: 'cloudflareBilling.zoneTypeSecondary',
    internal: 'cloudflareBilling.zoneTypeInternal'
  } as const;

  const locale = $derived(data.locale);
  const timeZone = $derived(data.settings.timeZone);
  const report = $derived(form?.report);
  const cycle = $derived(report && 'cycle' in report ? report.cycle : data.cycle);
  const canReadCycleOutcome = $derived(cycle?.backtest?.requiresClosingReview === true ||
    (form?.source === 'cycleOutcome' && Boolean(form.error)));
  let selectedSource = $derived<keyof typeof sources>(
    form?.source === 'cycleOutcome' && !canReadCycleOutcome ? 'cycle' : form?.source ?? 'unpaid'
  );
  const sourceHelp = $derived(selectedSource === 'cycle' || selectedSource === 'cycleOutcome'
    ? 'cloudflare-native-cycle-read-help' : undefined);
  const retryPage = $derived(form?.error && form.source === selectedSource ? form.page ?? 1 : 1);
  const retryCursor = $derived(selectedSource === 'registrar' && retryPage > 1 && form && 'cursor' in form
    ? form.cursor : undefined);
  const selectedPage = $derived(selectedSource === 'r2' || selectedSource === 'cycle' || selectedSource === 'cycleOutcome' ||
    (selectedSource === 'registrar' && !retryCursor) ? 1 : retryPage);
  const zoneFailure = $derived(form?.error && form.source === 'zones' && 'zoneOperation' in form ? form : null);
  const r2DateTime = $derived(new Intl.DateTimeFormat(locale, { timeZone, dateStyle: 'medium', timeStyle: 'medium' }));

  function errorMessage(code: string): string {
    switch (code) {
      case 'connectionNotFound': return t(locale, 'error.connectionNotFound');
      case 'credentialsChanged': return t(locale, 'cloudflareBilling.credentialsChanged');
      case 'cloudflareBilling.invalidRequest': return t(locale, 'cloudflareBilling.invalidRequest');
      case 'unsupported_cursor':
        if (form?.source === 'registrar') return t(locale, 'cloudflareBilling.registrarCursorExpired');
        if (form?.source === 'zones') return t(locale, 'cloudflareBilling.zoneSelectionExpired');
        return collectionError(locale, code);
      default: return collectionError(locale, code);
    }
  }

  function money(amount: string | null, currency: string | null): string {
    if (amount === null) return t(locale, 'common.unavailable');
    const fractionDigits = amount.split('.')[1]?.length ?? 0;
    if (fractionDigits > 100) return amount;
    if (currency === null) return formatNumber(locale, amount, { maximumFractionDigits: fractionDigits });
    const options = { style: 'currency', currency } as const;
    const minorDigits = new Intl.NumberFormat(locale, options).resolvedOptions().maximumFractionDigits ?? 0;
    if (fractionDigits <= minorDigits) return formatMoney(locale, currency, amount);
    return formatNumber(locale, amount, { ...options, maximumFractionDigits: fractionDigits });
  }

  function timestampWithZone(value: string): string {
    return formatDateTime(locale, timeZone, value) + ' (' + timeZone + ')';
  }

  function r2Quantity(id: typeof r2Meters[number]['id'], value: string): string {
    const [whole, fraction = ''] = value.split('.');
    // Decimal strings can have more fraction digits than Intl allows in a single call.
    const quantity = fraction.length <= 100
      ? formatNumber(locale, value, { maximumFractionDigits: fraction.length })
      : formatNumber(locale, whole!) + new Intl.NumberFormat(locale).formatToParts(1.1).find(part => part.type === 'decimal')!.value + fraction;
    return id === 'storage' ? t(locale, 'cloudflareBilling.r2GbMonth', { value: quantity }) : quantity;
  }

  function creditValidity(observedAt: string | undefined, validFrom: string | null, validTo: string | null): PlainMessageKey {
    const observed = observedAt ? Date.parse(observedAt) : NaN;
    const start = validFrom ? Date.parse(validFrom) : NaN;
    const end = validTo ? Date.parse(validTo) : NaN;
    if (start >= end) return 'common.unknown';
    if (observed >= end) return 'cloudflareBilling.creditExpired';
    if (observed < start) return 'cloudflareBilling.creditStartsLater';
    if (start <= observed && observed < end) return 'cloudflareBilling.creditValid';
    return 'common.unknown';
  }

  function creditPercentage(value: string | null): string {
    if (value === null) return t(locale, 'common.unavailable');
    return formatNumber(locale, value, {
      style: 'unit', unit: 'percent', maximumFractionDigits: value.split('.')[1]?.length ?? 0
    });
  }

  function flag(value: boolean | null): string {
    return t(locale, value === null ? 'common.unknown' : value ? 'common.yes' : 'common.no');
  }
</script>

<svelte:head>
  <title>{t(locale, 'cloudflareBilling.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href={'/connections/' + encodeURIComponent(data.connection.id) + '?view=billing'}>
      {data.connection.label}
    </a>
    <h1>{t(locale, 'cloudflareBilling.title')}</h1>
    <p class="page-description">{t(locale, 'cloudflareBilling.description')}</p>
  </div>
  <div class="tag-group"><span class="tag tag-warning">{t(locale, 'cloudflareBilling.experimental')}</span></div>
</header>

<section class="panel form-panel" aria-label={t(locale, 'cloudflareBilling.request')}>
  <form class="filter-bar billing-form" method="POST" action="?/read"
    aria-describedby={sourceHelp}>
    <label class="field">
      <span>{t(locale, 'cloudflareBilling.source')}</span>
      <select name="source" bind:value={selectedSource}>
        {#each Object.entries(sources) as [source, definition] (source)}
          {#if source !== 'cycleOutcome' || canReadCycleOutcome}
            <option value={source}
              data-cloudflare-native-cycle-source={source === 'cycle' ? '' : undefined}
              data-cloudflare-native-cycle-outcome-source={source === 'cycleOutcome' ? '' : undefined}>
              {t(locale, definition.label)}
            </option>
          {/if}
        {/each}
      </select>
    </label>
    <input type="hidden" name="page" value={selectedPage} />
    {#if retryCursor}<input type="hidden" name="cursor" value={retryCursor} />{/if}
    <button type="submit" class="button button-primary" data-cloudflare-native-cycle-submit={selectedSource === 'cycle' ? '' : undefined}>
      {t(locale, 'cloudflareBilling.request')}
    </button>
  </form>
  {#if selectedSource === 'registrar'}
    <p class="billing-source-hint">{t(locale, 'connectionPreview.cloudflareRegistrar')}</p>
  {:else if selectedSource === 'zones'}
    <p class="billing-source-hint">{t(locale, 'cloudflareBilling.zonePermissionNote')}</p>
  {:else if selectedSource === 'cycle'}
    <p class="billing-source-hint" id="cloudflare-native-cycle-read-help">{t(locale, 'cloudflareNativeCycle.readHelp')}</p>
  {:else if selectedSource === 'cycleOutcome'}
    <p class="billing-source-hint" id="cloudflare-native-cycle-read-help">{t(locale, 'cloudflareNativeCycle.outcomeReadHelp')}</p>
  {/if}
  {#if form?.error}
    <p class="request-error" role="alert">
      {errorMessage(form.error)}
      {#if form.retryAt}
        {t(locale, 'cloudflareBilling.retryAfter', { when: timestampWithZone(form.retryAt) })}
      {/if}
    </p>
    {#if zoneFailure}
      {#if zoneFailure.zoneOperation === 'compareZone'}
        <p class="billing-source-hint">{t(locale, 'cloudflareBilling.zoneOverlapUnconfirmed')}</p>
      {/if}
      <div class="page-controls zone-recovery">
        {@render backToZones(zoneFailure.page ?? 1)}
        {#if zoneFailure.zoneToken}
          {#if zoneFailure.zoneOperation === 'readZone' && 'zoneId' in zoneFailure && zoneFailure.zoneId}
            {@render retryZoneDetail(zoneFailure.zoneToken, zoneFailure.zoneId, zoneFailure.page ?? 1)}
          {:else if zoneFailure.zoneOperation === 'compareZone'}
            {@render compareZone(zoneFailure.zoneToken, zoneFailure.page ?? 1, t(locale, 'cloudflareBilling.zoneRetry'))}
          {/if}
        {/if}
      </div>
    {:else if selectedSource === 'registrar' && selectedPage > 1}
      <form class="page-controls" method="POST" action="?/read">
        <input type="hidden" name="source" value="registrar" />
        <button type="submit" name="page" value="1" class="button button-secondary">
          {t(locale, 'cloudflareBilling.registrarFirstPage')}
        </button>
      </form>
    {/if}
  {/if}
  <a class="billing-reference" href={sources[selectedSource].reference} target="_blank" rel="noreferrer">
    {t(locale, 'common.docs')}
  </a>
</section>

{#snippet field(value: string | null, labels?: Readonly<Record<string, PlainMessageKey>>)}
  {@const label = value !== null && labels ? lookup(labels, value) : undefined}
  <bdi>{label ? t(locale, label) : value ?? t(locale, 'common.unavailable')}</bdi>
{/snippet}

{#snippet timestamp(value: string | null, showTimeZone = false)}
  {#if value}
    <time datetime={value}>
      {value.length === 10 ? formatCalendarDate(locale, value)
        : showTimeZone ? timestampWithZone(value) : formatDateTime(locale, timeZone, value)}
    </time>
  {:else}
    {t(locale, 'common.unavailable')}
  {/if}
{/snippet}

{#snippet r2Timestamp(value: string | null)}
  {#if value}
    <time datetime={value}>{r2DateTime.format(Date.parse(value))} ({timeZone})</time>
  {:else}
    {t(locale, 'common.unavailable')}
  {/if}
{/snippet}

{#snippet r2Review(review: CloudflareR2BillingReview | undefined)}
  <section class="panel" aria-labelledby="cloudflare-r2-billing-result">
    <header class="panel-heading">
      <div>
        <h2 id="cloudflare-r2-billing-result">{t(locale, 'cloudflareBilling.r2')}</h2>
        {#if review && form?.observedAt}
          <p>{t(locale, 'cloudflareBilling.retrieved', { when: timestampWithZone(form.observedAt) })}</p>
        {/if}
        {#if review && review.state !== 'ready'}
          <p>{t(locale, r2UnavailableStates[review.state])}</p>
        {/if}
      </div>
    </header>

    {#if review?.subscriptionId}
      <dl class="overview-facts">
        <div>
          <dt>{t(locale, 'cloudflareBilling.zoneSubscriptionId')}</dt>
          <dd><bdi>{review.subscriptionId}</bdi></dd>
        </div>
        <div>
          <dt>{t(locale, 'cloudflareBilling.r2CycleAnchor')}</dt>
          <dd>{@render r2Timestamp(review.anchor)}</dd>
        </div>
        <div>
          <dt>{t(locale, 'cloudflareBilling.r2MeteredPeriodStart')}</dt>
          <dd>{@render r2Timestamp(review.periodStart)}</dd>
        </div>
        <div>
          <dt>{t(locale, 'cloudflareBilling.r2NextBillingDue')}</dt>
          <dd>{@render r2Timestamp(review.periodEnd)}</dd>
        </div>
      </dl>
    {/if}

    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby="cloudflare-r2-billing-result" tabindex="0">
      <table class="r2-meter-table">
        <thead>
          <tr>
            <th scope="col">{t(locale, 'metric.metric')}</th>
            <th scope="col" class="r2-number">{t(locale, 'cloudflareBilling.r2PublicMonthlyAllowance')}</th>
            {#if review?.state === 'ready'}
              <th scope="col" class="r2-number">{t(locale, 'cloudflareBilling.r2MeteredUsage')}</th>
              <th scope="col">{t(locale, 'cloudflareBilling.r2MeteredThrough')}</th>
            {/if}
          </tr>
        </thead>
        <tbody>
          {#each r2Meters as { id, label } (id)}
            <tr>
              <th scope="row">{t(locale, label)}</th>
              <td class="numeric-value"><bdi>{r2Quantity(id, cloudflareR2PublicAllowances[id])}</bdi></td>
              {#if review?.state === 'ready'}
                {@const meter = review.meters.find(entry => entry.id === id)}
                <td class="numeric-value">
                  <bdi>{meter?.used == null ? t(locale, 'common.unavailable') : r2Quantity(id, meter.used)}</bdi>
                </td>
                <td>{@render r2Timestamp(meter?.through ?? null)}</td>
              {/if}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>

    <div class="r2-notes">
      {#if review?.state === 'ready'}
        <p>{t(locale, 'cloudflareBilling.r2MeteredUsageNote')}</p>
      {/if}
      <p>{t(locale, 'cloudflareBilling.r2AllowanceNote')}</p>
      <a href={r2PricingReference} target="_blank" rel="noreferrer">{t(locale, 'cloudflareBilling.r2PricingReference')}</a>
    </div>
  </section>
{/snippet}

{#snippet retryZoneDetail(zoneToken: string, zoneId: string, page: number)}
  <form method="POST" action="?/readZone">
    <input type="hidden" name="zoneToken" value={zoneToken} />
    <input type="hidden" name="zoneId" value={zoneId} />
    <input type="hidden" name="page" value={page} />
    <button type="submit" class="button button-secondary zone-action">
      {t(locale, 'cloudflareBilling.zoneRetry')}
    </button>
  </form>
{/snippet}

{#snippet compareZone(zoneToken: string, page: number, buttonText: string)}
  <form method="POST" action="?/compareZone">
    <input type="hidden" name="zoneToken" value={zoneToken} />
    <input type="hidden" name="page" value={page} />
    <button type="submit" class="button button-secondary zone-action">{buttonText}</button>
  </form>
{/snippet}

{#snippet backToZones(page: number)}
  <form method="POST" action="?/read">
    <input type="hidden" name="source" value="zones" />
    <input type="hidden" name="page" value={page} />
    <button type="submit" class="button button-secondary zone-action">{t(locale, 'cloudflareBilling.zoneBack')}</button>
  </form>
{/snippet}

{#snippet subscriptionFacts(subscription: CloudflareZoneSubscription)}
  <dl class="overview-facts">
    <div>
      <dt>{t(locale, 'cloudflareBilling.zoneSubscriptionId')}</dt>
      <dd>{@render field(subscription.id)}</dd>
    </div>
    <div>
      <dt>{t(locale, 'cloudflareBilling.plan')}</dt>
      <dd>{@render field(subscription.plan)}</dd>
    </div>
    <div>
      <dt>{t(locale, 'cloudflareBilling.zoneSubscriptionState')}</dt>
      <dd>{@render field(subscription.state, subscriptionStates)}</dd>
    </div>
    <div>
      <dt>{t(locale, 'cloudflareBilling.frequency')}</dt>
      <dd>{@render field(subscription.frequency, billingFrequencies)}</dd>
    </div>
    <div>
      <dt>{t(locale, 'cloudflareBilling.zoneCurrentPeriodStart')}</dt>
      <dd>{@render timestamp(subscription.periodStart, true)}</dd>
    </div>
    <div>
      <dt>{t(locale, 'cloudflareBilling.zoneCurrentPeriodEnd')}</dt>
      <dd>{@render timestamp(subscription.periodEnd, true)}</dd>
    </div>
    <div>
      <dt>{t(locale, 'cloudflareBilling.zoneCyclePrice')}</dt>
      <dd><bdi>{money(subscription.amount, subscription.currency)}</bdi></dd>
    </div>
    <div>
      <dt>{t(locale, 'cloudflareBilling.zoneExternallyManaged')}</dt>
      <dd>{flag(subscription.externallyManaged)}</dd>
    </div>
    <div>
      <dt>{t(locale, 'cloudflareBilling.zoneContractPlan')}</dt>
      <dd>{flag(subscription.isContract)}</dd>
    </div>
  </dl>
  <p class="panel-note">{t(locale, 'cloudflareBilling.zonePriceNote')}</p>
{/snippet}

{#if report?.source === 'r2' || selectedSource === 'r2'}
  {@render r2Review(report?.source === 'r2' ? report.review : undefined)}
{/if}

{#if cycle}
  <CloudflareNativeCycleForecast {locale} {cycle} id="cloudflare-native-cycle-billing-title" standalone canImportHistory />
{/if}

{#if report && report.source !== 'r2' && !('cycle' in report)}
  {@const definition = report.source === 'zoneSubscription' || report.source === 'zoneComparison' ? sources.zones : sources[report.source]}
  {@const reportLabel = report.source === 'zoneSubscription' ? 'cloudflareBilling.zoneSubscription'
    : report.source === 'zoneComparison' ? 'cloudflareBilling.zoneComparison' : definition.label}
  <section class="panel" aria-labelledby="cloudflare-billing-result">
    <header class="panel-heading">
      <div>
        <h2 id="cloudflare-billing-result">{t(locale, reportLabel)}</h2>
        {#if form?.observedAt}
          <p>{t(locale, 'cloudflareBilling.retrieved', { when: timestampWithZone(form.observedAt) })}</p>
        {/if}
        {#if report.source === 'registrar' && report.rows.length}
          <p>{t(locale, 'cloudflareBilling.registrarReceiptNote')}</p>
        {/if}
      </div>
    </header>

    {#if report.source === 'unpaid' && report.rows.length}
      <div class="balance-summary">
        <h3>{t(locale, 'cloudflareBilling.outstanding')}</h3>
        {#if report.totals}
          <ul class="balance-values">
            {#each report.totals as total (total.currency)}
              <li><bdi>{total.currency}</bdi> <bdi class="numeric-value">{money(total.value, total.currency)}</bdi></li>
            {/each}
          </ul>
        {:else}
          <p>{t(locale, 'cloudflareBilling.outstandingUnavailable')}</p>
        {/if}
      </div>
    {/if}

    {#if report.source === 'zoneSubscription'}
      <dl class="overview-facts zone-identity">
        <div>
          <dt>{t(locale, 'cloudflareBilling.zoneName')}</dt>
          <dd>{@render field(report.zone.name)}</dd>
        </div>
        <div>
          <dt>{t(locale, 'cloudflareBilling.zoneStatus')}</dt>
          <dd>{@render field(report.zone.status, zoneStatuses)}</dd>
        </div>
        <div>
          <dt>{t(locale, 'cloudflareBilling.zoneType')}</dt>
          <dd>{@render field(report.zone.type, zoneTypes)}</dd>
        </div>
      </dl>
      {#if report.subscription}
        {@render subscriptionFacts(report.subscription)}
      {:else}
        <p class="panel-empty">{t(locale, 'cloudflareBilling.zoneNoSubscription')}</p>
      {/if}
      <div class="report-pagination zone-result-actions">
        <p>{t(locale, 'cloudflareBilling.zoneOverlapUnconfirmed')}</p>
        <div class="page-controls">
          {@render backToZones(report.page)}
          {#if report.comparisonToken}
            {@render compareZone(report.comparisonToken, report.page, t(locale, 'cloudflareBilling.zoneCompare'))}
          {/if}
          <a href={zoneSubscriptionReference} target="_blank" rel="noreferrer">{t(locale, 'common.docs')}</a>
        </div>
      </div>
    {:else if report.source === 'zoneComparison'}
      {@const matched = report.subscription?.id === report.subscriptionId}
      <dl class="overview-facts">
        <div>
          <dt>{t(locale, 'cloudflareBilling.zoneName')}</dt>
          <dd>{@render field(report.zoneName)}</dd>
        </div>
        <div>
          <dt>{t(locale, 'cloudflareBilling.zoneSubscriptionId')}</dt>
          <dd>{@render field(report.subscriptionId)}</dd>
        </div>
      </dl>
      <p class="panel-note">{t(locale, matched ? 'cloudflareBilling.zoneOverlapMatched' : 'cloudflareBilling.zoneOverlapNotConfirmed')}</p>
      <div class="report-pagination page-controls">
        {@render backToZones(report.page)}
        <a href={accountSubscriptionReference} target="_blank" rel="noreferrer">{t(locale, 'common.docs')}</a>
      </div>
    {:else if report.source === 'credits'}
      {@const credits = report.credits}
      {#if credits.hasRecord === false}
        <p class="panel-empty">{t(locale, definition.empty)}</p>
      {:else if credits.hasRecord === null}
        <p class="panel-empty">{t(locale, 'cloudflareBilling.creditRecordUnknown')}</p>
      {/if}
      <dl class="overview-facts">
        {#if credits.hasRecord !== false}
          <div>
            <dt>{t(locale, 'cloudflareBilling.creditConfirmedBalance')}</dt>
            <dd><bdi>{money(credits.confirmedBalance, credits.currency)}</bdi></dd>
          </div>
          <div>
            <dt>{t(locale, 'cloudflareBilling.creditOriginalAmount')}</dt>
            <dd><bdi>{money(credits.originalAmount, credits.currency)}</bdi></dd>
          </div>
          <div>
            <dt>{t(locale, 'common.currency')}</dt>
            <dd>{@render field(credits.currency)}</dd>
          </div>
        {/if}
        <div>
          <dt>{t(locale, 'cloudflareBilling.creditEligibility')}</dt>
          <dd>{t(locale, credits.eligible === null ? 'common.unknown' : credits.eligible
            ? 'cloudflareBilling.creditEligible' : 'cloudflareBilling.creditIneligible')}</dd>
        </div>
        {#if credits.hasRecord !== false}
          <div>
            <dt>{t(locale, 'cloudflareBilling.creditValidity')}</dt>
            <dd>{t(locale, creditValidity(form?.observedAt, credits.validFrom, credits.validTo))}</dd>
          </div>
          <div>
            <dt>{t(locale, 'cloudflareBilling.creditValidFrom')}</dt>
            <dd>{@render timestamp(credits.validFrom)}</dd>
          </div>
          <div>
            <dt>{t(locale, 'cloudflareBilling.creditExpiresAt')}</dt>
            <dd>{@render timestamp(credits.validTo)}</dd>
          </div>
          <div>
            <dt>{t(locale, 'cloudflareBilling.creditDaysRemaining')}</dt>
            <dd><bdi>{credits.daysRemaining === null ? t(locale, 'common.unavailable') : formatNumber(locale, credits.daysRemaining)}</bdi></dd>
          </div>
          <div>
            <dt>{t(locale, 'cloudflareBilling.creditConsumed')}</dt>
            <dd><bdi>{creditPercentage(credits.percentConsumed)}</bdi></dd>
          </div>
          <div>
            <dt>{t(locale, 'cloudflareBilling.creditProjectedDepletion')}</dt>
            <dd>{@render timestamp(credits.projectedDepletionAt)}</dd>
          </div>
        {/if}
      </dl>
    {:else if report.rows.length}
      {#if report.source === 'zones' && report.zoneToken}
        <form id="cloudflare-zone-inventory" method="POST" action="?/readZone">
          <input type="hidden" name="zoneToken" value={report.zoneToken} />
          <input type="hidden" name="page" value={report.page} />
        </form>
      {/if}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
      <div class="table-scroll" role="region" aria-labelledby="cloudflare-billing-result" tabindex="0">
        {#if report.source === 'zones'}
          <table>
            <thead>
              <tr>
                <th scope="col">{t(locale, 'cloudflareBilling.zoneName')}</th>
                <th scope="col">{t(locale, 'cloudflareBilling.zoneStatus')}</th>
                <th scope="col">{t(locale, 'cloudflareBilling.zoneType')}</th>
                <th scope="col">{t(locale, 'common.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {#each report.rows as row (row.id)}
                <tr>
                  <th scope="row" class="domain-name">{@render field(row.name)}</th>
                  <td>{@render field(row.status, zoneStatuses)}</td>
                  <td>{@render field(row.type, zoneTypes)}</td>
                  <td>
                    {#if report.zoneToken}
                      <button type="submit" form="cloudflare-zone-inventory" name="zoneId" value={row.id}
                        class="button button-secondary zone-action"
                        aria-label={t(locale, 'cloudflareBilling.zoneDetailsFor', { zone: row.name })}>
                        {t(locale, 'common.details')}
                      </button>
                    {/if}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        {:else if report.source === 'subscriptions'}
          <table>
            <thead>
              <tr>
                <th scope="col">{t(locale, 'cloudflareBilling.plan')}</th>
                <th scope="col">{t(locale, 'common.status')}</th>
                <th scope="col">{t(locale, 'cloudflareBilling.frequency')}</th>
                <th scope="col">{t(locale, 'cloudflareBilling.periodStart')}</th>
                <th scope="col">{t(locale, 'cloudflareBilling.periodEnd')}</th>
                <th scope="col">{t(locale, 'common.currency')}</th>
                <th scope="col" class="money-column">{t(locale, 'cloudflareBilling.subscriptionPrice')}</th>
              </tr>
            </thead>
            <tbody>
              {#each report.rows as row, index (index)}
                <tr>
                  <th scope="row">
                    {@render field(row.plan)}
                    {#if row.id}<bdi class="table-secondary">{row.id}</bdi>{/if}
                  </th>
                  <td>{@render field(row.state, subscriptionStates)}</td>
                  <td>{@render field(row.frequency, billingFrequencies)}</td>
                  <td>{@render timestamp(row.periodStart)}</td>
                  <td>{@render timestamp(row.periodEnd)}</td>
                  <td>{@render field(row.currency)}</td>
                  <td class="numeric-value money-column"><bdi>{money(row.amount, row.currency)}</bdi></td>
                </tr>
              {/each}
            </tbody>
          </table>
        {:else if report.source === 'registrar'}
          <table>
            <thead>
              <tr>
                <th scope="col">{t(locale, 'cloudflareBilling.registrarDomain')}</th>
                <th scope="col">{t(locale, 'common.status')}</th>
                <th scope="col">{t(locale, 'cloudflareBilling.registrarCreatedAt')}</th>
                <th scope="col">{t(locale, 'cloudflareBilling.registrarExpiresAt')}</th>
                <th scope="col">{t(locale, 'cloudflareBilling.registrarAutoRenew')}</th>
                <th scope="col">{t(locale, 'cloudflareBilling.registrarLocked')}</th>
                <th scope="col">{t(locale, 'cloudflareBilling.registrarPrivacy')}</th>
                <th scope="col">{t(locale, 'common.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {#each report.rows as row (row.domainName)}
                <tr>
                  <th scope="row" class="domain-name"><bdi>{row.domainName}</bdi></th>
                  <td>{t(locale, registrarStatuses[row.status])}</td>
                  <td>{@render timestamp(row.createdAt)}</td>
                  <td>{@render timestamp(row.expiresAt)}</td>
                  <td>{t(locale, row.autoRenew ? 'cloudflareBilling.registrarOn' : 'cloudflareBilling.registrarOff')}</td>
                  <td>{t(locale, row.locked ? 'cloudflareBilling.registrarOn' : 'cloudflareBilling.registrarOff')}</td>
                  <td>{t(locale, row.privacyMode === 'redaction' ? 'cloudflareBilling.registrarPrivacyRedaction' : 'cloudflareBilling.registrarPrivacyOff')}</td>
                  <td>
                    {#if row.status === 'active'}
                      <form method="POST" action="/costs/contracts?/draft#create-contract">
                        <input type="hidden" name="registrarDomain" value={row.domainName} />
                        <input type="hidden" name="registrarConnection" value={data.connection.id} />
                        <button class="button button-secondary registrar-contract" type="submit"
                          aria-label={t(locale, 'cloudflareBilling.registrarCreateContract') + ' · ' + row.domainName}>
                          {t(locale, 'cloudflareBilling.registrarCreateContract')}
                        </button>
                      </form>
                    {/if}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        {:else}
          <table>
            <thead>
              <tr>
                <th scope="col">{t(locale, 'cloudflareBilling.invoiceId')}</th>
                <th scope="col">{t(locale, 'cloudflareBilling.date')}</th>
                <th scope="col">{t(locale, 'cloudflareBilling.type')}</th>
                <th scope="col">{t(locale, 'cloudflareBilling.action')}</th>
                <th scope="col">{t(locale, 'common.status')}</th>
                <th scope="col">{t(locale, 'common.currency')}</th>
                <th scope="col" class="money-column">{t(locale, 'cloudflareBilling.amount')}</th>
                <th scope="col" class="money-column">{t(locale, 'cloudflareBilling.remaining')}</th>
              </tr>
            </thead>
            <tbody>
              {#each report.rows as row, index (index)}
                <tr>
                  <th scope="row">{@render field(row.invoiceId)}</th>
                  <td>{@render timestamp(row.occurredAt)}</td>
                  <td>{@render field(row.type)}</td>
                  <td>{@render field(row.action)}</td>
                  <td>{@render field(row.status)}</td>
                  <td>{@render field(row.currency)}</td>
                  <td class="numeric-value money-column"><bdi>{money(row.amount, row.currency)}</bdi></td>
                  <td class="numeric-value money-column"><bdi>{money(row.remaining, row.currency)}</bdi></td>
                </tr>
              {/each}
            </tbody>
          </table>
        {/if}
      </div>
    {:else}
      <p class="panel-empty">{t(locale, definition.empty)}</p>
    {/if}

    {#if report.source === 'registrar'}
      <nav class="report-pagination page-controls" aria-label={t(locale, definition.label)}>
        {#if report.page > 1}
          <form method="POST" action="?/read">
            <input type="hidden" name="source" value="registrar" />
            <button type="submit" name="page" value="1" class="button button-secondary">
              {t(locale, 'cloudflareBilling.registrarFirstPage')}
            </button>
          </form>
        {/if}
        <span>{t(locale, 'providerDashboard.numberedPage', { page: formatNumber(locale, report.page) })}</span>
        {#if report.hasNext && report.nextPageToken}
          <form method="POST" action="?/read">
            <input type="hidden" name="source" value="registrar" />
            <input type="hidden" name="cursor" value={report.nextPageToken} />
            <button type="submit" name="page" value={report.page + 1} class="button button-secondary">
              {t(locale, 'projects.next')}
            </button>
          </form>
        {/if}
      </nav>
    {:else if 'hasNext' in report && (report.page > 1 || report.hasNext)}
      <nav class="report-pagination" aria-label={t(locale, definition.label)}>
        <form class="page-controls" method="POST" action="?/read">
          <input type="hidden" name="source" value={report.source} />
          {#if report.page > 1}
            <button type="submit" name="page" value={report.page - 1} class="button button-secondary">
              {t(locale, 'projects.previous')}
            </button>
          {/if}
          <span>{t(locale, 'providerDashboard.numberedPage', { page: formatNumber(locale, report.page) })}</span>
          {#if report.hasNext}
            <button type="submit" name="page" value={report.page + 1} class="button button-secondary">
              {t(locale, 'projects.next')}
            </button>
          {/if}
        </form>
      </nav>
    {/if}
  </section>
{/if}

<style>
  .billing-form {
    padding: 0;
  }

  .billing-reference {
    display: inline-block;
    margin-block-start: 0.75rem;
    font-size: 0.86rem;
  }

  .request-error {
    margin-block-start: 0.75rem;
    color: var(--danger);
  }

  .billing-source-hint {
    margin-block-start: 0.75rem;
    color: var(--muted);
    font-size: 0.86rem;
  }

  .zone-recovery,
  .zone-result-actions .page-controls {
    margin-block-start: 0.75rem;
  }

  .zone-identity {
    border-block-end: 1px solid var(--border);
  }

  .balance-summary,
  .report-pagination {
    padding: 0.75rem 1rem;
  }

  .balance-values,
  .page-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 1rem;
  }

  .balance-values {
    margin-block: 0.375rem 0;
    padding: 0;
    list-style: none;
  }

  .money-column {
    text-align: end;
    white-space: nowrap;
  }

  .r2-meter-table th {
    white-space: normal;
  }

  .r2-meter-table tbody th {
    min-inline-size: 0;
  }

  .r2-meter-table time {
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .r2-number {
    text-align: end;
  }

  .r2-notes {
    display: grid;
    gap: 0.375rem;
    padding: 0.75rem 1rem;
    border-block-start: 1px solid var(--border);
    color: var(--muted);
    font-size: 0.86rem;
  }

  .r2-notes a {
    justify-self: start;
  }

  td bdi, th bdi {
    overflow-wrap: anywhere;
  }

  .domain-name :global(bdi) {
    display: block;
    max-inline-size: 21rem;
  }

  .registrar-contract,
  .zone-action {
    display: inline-flex;
    align-items: center;
    min-block-size: 2.75rem;
  }

  .report-pagination {
    border-block-start: 1px solid var(--border);
  }
</style>
