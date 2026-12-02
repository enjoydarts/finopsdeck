<script lang="ts">
  import { t,type Locale } from '$lib/i18n';
  import type { ContractInput } from '$lib/server/contracts';
  import { currencyOptions } from './preference-options';

  let { locale,currentCurrency,value,connections,projects }: {
    locale: Locale; currentCurrency: string; value?: Partial<ContractInput>;
    connections: {id:string;label:string}[]; projects: {id:string;name:string}[];
  } = $props();

  const taxOptions = {
    unknown:'contracts.taxUnknown', included:'contracts.taxIncluded', excluded:'contracts.taxExcluded', exempt:'contracts.taxExempt'
  } as const;
  const codes = Intl.supportedValuesOf('currency');
  let currencyList = $derived(currencyOptions(locale,codes));
  let payer = $derived(value?.connectionId ?? (value?.billingMode === 'connection' ? 'missing' : ''));
</script>

<label class="field">
  <span>{t(locale,'common.name')}</span>
  <input name="name" maxlength="100" required value={value?.name ?? ''} />
</label>
<div class="split-grid">
  <label class="field">
    <span>{t(locale,'contracts.cycleAmount')}</span>
    <input name="amount" inputmode="decimal" maxlength="40" required value={value?.amount ?? ''} />
    <small>{t(locale,'contracts.decimalHint')}</small>
  </label>
  <label class="field">
    <span>{t(locale,'common.currency')}</span>
    <input name="currency" list="contract-currencies" maxlength="3" autocapitalize="characters" required
      value={value?.currency ?? currentCurrency} />
  </label>
</div>
<datalist id="contract-currencies">
  {#each currencyList as choice (choice.value)}
    <option value={choice.value} label={choice.label}></option>
  {/each}
</datalist>
<div class="split-grid">
  <label class="field">
    <span>{t(locale,'contracts.cadence')}</span>
    <select name="cadence" value={value?.cadence ?? 'monthly'}>
      <option value="monthly">{t(locale,'contracts.monthly')}</option>
      <option value="yearly">{t(locale,'contracts.yearly')}</option>
    </select>
  </label>
  <label class="field">
    <span>{t(locale,'contracts.firstRenewal')}</span>
    <input name="firstRenewalOn" type="date" required value={value?.firstRenewalOn ?? ''} />
  </label>
  <label class="field">
    <span>{t(locale,'contracts.startsOn')}</span>
    <input name="startsOn" type="date" required value={value?.startsOn ?? ''} />
  </label>
  <label class="field">
    <span>{t(locale,'contracts.endsOn')}</span>
    <input name="endsOn" type="date" value={value?.endsOn ?? ''} />
  </label>
  <label class="field">
    <span>{t(locale,'contracts.taxTreatment')}</span>
    <select name="taxTreatment" value={value?.taxTreatment ?? 'unknown'}>
      {#each Object.entries(taxOptions) as [key,label] (key)}
        <option value={key}>{t(locale,label)}</option>
      {/each}
    </select>
  </label>
  <label class="field">
    <span>{t(locale,'contracts.taxAmount')}</span>
    <input name="taxAmount" inputmode="decimal" maxlength="40" value={value?.taxAmount ?? ''} />
  </label>
  <label class="field">
    <span>{t(locale,'common.connection')}</span>
    <select name="connectionId" value={payer}>
      <option value="">{t(locale,'contracts.manual')}</option>
      {#if payer === 'missing'}<option value="missing">{t(locale,'contracts.payerMissing')}</option>{/if}
      {#each connections as connection (connection.id)}
        <option value={connection.id}>{connection.label}</option>
      {/each}
    </select>
  </label>
  <label class="field">
    <span>{t(locale,'projects.project')}</span>
    <select name="projectId" value={value?.projectId ?? ''}>
      <option value="">{t(locale,'projects.unassigned')}</option>
      {#each projects as project (project.id)}
        <option value={project.id}>{project.name}</option>
      {/each}
    </select>
  </label>
</div>
<label class="field">
  <span>{t(locale,'contracts.url')}</span>
  <input name="url" type="url" maxlength="1024" value={value?.url ?? ''} />
</label>
