<script lang="ts">
  import { tick } from 'svelte';

  let { name, label, hint, searchLabel, noResults, chooseLabel, options, initial }: {
    name: string;
    label: string;
    hint: string;
    searchLabel: string;
    noResults: string;
    chooseLabel: string;
    options: { value: string; label: string; alias?: string }[];
    initial: string;
  } = $props();

  const id = $props.id();
  let selected = $derived(initial);
  let open = $state(false);
  let query = $state<string | null>(null);
  let active = $state(-1);
  let input: HTMLInputElement;
  let selectedLabel = $derived(options.find(option => option.value === selected)?.label ?? selected);
  let filtered = $derived.by(() => {
    const needle = query?.trim().toLowerCase().replaceAll('_', ' ');
    if (!needle) return options;
    return options.filter(option => (option.label + ' ' + (option.alias ?? '')).toLowerCase().replaceAll('_', ' ').includes(needle));
  });

  function choose(value: string) {
    selected = value;
    close();
  }

  function close() {
    input.setCustomValidity('');
    query = null;
    active = -1;
    open = false;
  }

  function blur() {
    if (query === null) return close();
    const term = query.trim().toLowerCase();
    const exact = filtered.find(option => [option.value, option.label, option.alias].some(text => text?.toLowerCase() === term));
    if (exact || filtered.length === 1) return choose((exact ?? filtered[0]!).value);
    input.setCustomValidity(chooseLabel);
    open = false;
  }

  function edit(value: string) {
    query = value;
    open = true;
    active = filtered.length ? 0 : -1;
    input.setCustomValidity(chooseLabel);
  }

  function show() {
    open = true;
    input.select();
  }

  function keydown(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      close();
      input.select();
    } else if (event.key === 'Enter' && open) {
      event.preventDefault();
      if (filtered[active]) choose(filtered[active].value);
      else if (query === null) close();
    } else if (event.key === 'Tab' && query !== null && filtered[active]) {
      choose(filtered[active].value);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      open = true;
      if (!filtered.length) return;
      if (event.key === 'ArrowDown') active = Math.min(active + 1, filtered.length - 1);
      else active = active < 0 ? filtered.length - 1 : Math.max(active - 1, 0);
      void tick().then(() => document.getElementById(id + '-' + active)?.scrollIntoView({ block: 'nearest' }));
    }
  }
</script>

<div class="field">
  <label for={id}>{label}</label>
  <div class="preference-picker">
    <input bind:this={input} {id} type="text" role="combobox" aria-autocomplete="list" aria-expanded={open}
      aria-controls={id + '-list'} aria-activedescendant={open && active >= 0 ? id + '-' + active : undefined}
      aria-describedby={id + '-hint'} autocomplete="off" spellcheck="false" placeholder={searchLabel}
      value={query ?? selectedLabel} onfocus={show} onclick={() => { if (!open) show(); }} onblur={blur}
      oninput={event => edit(event.currentTarget.value)} onkeydown={keydown} />
    <input type="hidden" {name} value={selected} />
    <div class="results" hidden={!open}>
      <div id={id + '-list'} role="listbox" aria-label={label}>
        {#if open}
          {#each filtered as option, index (option.value)}
            <button type="button" role="option" tabindex="-1" id={id + '-' + index}
              class:active={index === active} aria-selected={active < 0 ? option.value === selected : index === active}
              onpointerdown={event => event.preventDefault()} onclick={() => choose(option.value)}>{option.label}</button>
          {/each}
        {/if}
      </div>
      {#if open && !filtered.length}<p role="status">{noResults}</p>{/if}
    </div>
  </div>
  <small id={id + '-hint'}>{hint}</small>
</div>

<style>
  .preference-picker { position: relative; }
  .results {
    position: absolute;
    z-index: 3;
    inset-inline: 0;
    inset-block-start: calc(100% + .2rem);
    overflow-y: auto;
    max-block-size: 15rem;
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    box-shadow: 0 4px 12px rgb(0 0 0 / 12%);
  }
  .results button { display: block; width: 100%; padding: .65rem; text-align: start; color: var(--text); font: inherit; font-weight: 450; }
  .results button[aria-selected='true'] { font-weight: 700; }
  .results button:hover, .results button.active { background: var(--surface-muted); }
  .results p { padding: .65rem; }
</style>
