<script lang="ts">
  import { formatNumber,t } from '$lib/i18n';
  import type { PageProps } from './$types';

  let {data,form}:PageProps=$props();
  let locale=$derived(data.locale);
  let input=$derived(form?.input ?? data.input);
  const quantityLabels = {
    requests:'metric.requests',tokens:'metric.tokens',hours:'metric.hours',gigabytes:'metric.gigabytes',units:'metric.units'
  } as const;
  const fields = {
    quantity:'whatIf.quantity',freeUnits:'whatIf.freeUnits',includedUnits:'whatIf.includedUnits',
    minimumUsageCharge:'whatIf.minimum',fixedFee:'whatIf.fixedFee',price:'whatIf.initialPrice'
  } as const;
  const totals = {
    meteredUnits:'whatIf.meteredUnits',usageCharge:'whatIf.usageCharge',minimumAdjustment:'whatIf.minimumAdjustment',
    fixedFee:'whatIf.fixedFee',total:'whatIf.monthlyTotal'
  } as const;
  const resultFields = ['meteredUnits','usageCharge','minimumAdjustment','fixedFee','total'] as const;
  let decimalSeparator = $derived(new Intl.NumberFormat(locale).formatToParts(1.1).find(part=>part.type==='decimal')?.value);
  let numericPattern = $derived('[0-9]+(' + (decimalSeparator===','?'[.,]':'\\.') + '[0-9]{1,18})?');
  const monetary = (value:string) => formatNumber(locale,value,{
    style:'currency',currency:input.currency,maximumFractionDigits:36
  });
  const number = (value:string) => formatNumber(locale,value,{maximumFractionDigits:18});
</script>

<svelte:head><title>{t(locale,'whatIf.title')}</title></svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href="/costs">{t(locale,'costs.title')}</a>
    <h1>{t(locale,'whatIf.title')}</h1>
    <p class="page-description">{t(locale,'whatIf.description')}</p>
  </div>
  <a class="button button-secondary" href="/costs/what-if/openrouter" data-sveltekit-preload-data="false">{t(locale,'catalogScenario.title')}</a>
</header>

<form method="POST" class="panel quote-form">
  <div class="comparison-fields">
    <label class="field">
      <span>{t(locale,'common.currency')}</span>
      <input name="currency" type="text" maxlength="3" pattern={'[A-Za-z]{3}'} value={input.currency} required />
    </label>
    <label class="field">
      <span>{t(locale,'whatIf.unit')}</span>
      <select name="unit" value={input.unit}>
        {#each data.units as unit (unit)}
          <option value={unit}>{t(locale,quantityLabels[unit])}</option>
        {/each}
      </select>
    </label>
  </div>
  <div class="quote-cases">
    {#each (['baseline','scenario'] as const) as key (key)}
      {@const entry = input[key]}
      <fieldset>
        <legend>{t(locale,key==='baseline'?'whatIf.baseline':'whatIf.scenario')}</legend>
        <div class="comparison-fields">
          {#each data.caseFields as field (field)}
            <label class="field">
              <span>{t(locale,fields[field])}</span>
              <input name={key+'_'+field} type="text" inputmode="decimal" pattern={numericPattern}
                value={entry[field]} maxlength="49" required={field==='quantity' || field==='price'} />
            </label>
          {/each}
        </div>
        <details open={entry.tiers.some(tier=>tier.through || tier.nextPrice) || undefined}>
          <summary>{t(locale,'whatIf.additionalTiers')}</summary>
          <p>{t(locale,'whatIf.tierHelp')}</p>
          {#each entry.tiers as tier,index (index)}
            <div class="comparison-fields tier">
              <label class="field">
                <span>{t(locale,'whatIf.through')}</span>
                <input name={key+'_through'+index} type="text" inputmode="decimal" pattern={numericPattern}
                  value={tier.through} maxlength="49" />
              </label>
              <label class="field">
                <span>{t(locale,'whatIf.nextPrice')}</span>
                <input name={key+'_nextPrice'+index} type="text" inputmode="decimal" pattern={numericPattern}
                  value={tier.nextPrice} maxlength="49" />
              </label>
            </div>
          {/each}
        </details>
      </fieldset>
    {/each}
  </div>
  {#if form?.invalid}<p role="alert">{t(locale,'whatIf.invalid')}</p>{/if}
  <div><button class="button button-primary" type="submit">{t(locale,'whatIf.calculate')}</button></div>
</form>

{#if form?.report}
  {@const report = form.report}
  <section class="panel quote-results" aria-labelledby="what-if-results">
    <h2 id="what-if-results">{t(locale,'whatIf.results')}</h2>
    <div class="table-scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">{t(locale,'whatIf.amount')}</th>
            <th scope="col">{t(locale,'whatIf.baseline')}</th>
            <th scope="col">{t(locale,'whatIf.scenario')}</th>
          </tr>
        </thead>
        <tbody>
          {#each resultFields as key (key)}
            <tr data-what-if-field={key}>
              <th scope="row">{t(locale,totals[key])}</th>
              <td data-baseline={report.baseline[key]}>{key==='meteredUnits'?number(report.baseline[key]):monetary(report.baseline[key])}</td>
              <td data-scenario={report.scenario[key]}>{key==='meteredUnits'?number(report.scenario[key]):monetary(report.scenario[key])}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    <p><strong>{t(locale,'whatIf.delta')}</strong> <span data-what-if-delta={report.delta}>{monetary(report.delta)}</span></p>
  </section>
{/if}

<style>
  .quote-form, .quote-cases, .comparison-fields {
    display: grid;
    gap: 1rem;
  }
  .quote-cases {
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 24rem), 1fr));
  }
  .comparison-fields {
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr));
  }
  fieldset {
    border: 1px solid var(--color-border, currentColor);
    padding: 1rem;
    min-inline-size: 0;
  }
  legend {
    padding-inline: .35rem;
    font-weight: 600;
  }
  details { margin-block-start: 1rem; }
  summary { cursor: pointer; }
  .tier + .tier { margin-block-start: .75rem; }
  .quote-results { margin-block-start: 1rem; }
  .table-scroll { overflow-x: auto; }
  td { overflow-wrap: anywhere; }
</style>
