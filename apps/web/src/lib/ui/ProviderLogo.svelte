<script lang="ts">
  import { findProvider } from '$lib/providers';
  import { providerLogo } from './provider-logo';

  let { providerId, size = 'medium' }: { providerId: string; size?: 'small' | 'medium' | 'large' } = $props();
  let provider = $derived(findProvider(providerId));
  let logo = $derived(providerLogo(provider));
</script>

{#snippet image(file: string, alt: string)}
  <img src={'/provider-logos/' + file} {alt} width="32" height="32" loading="lazy" decoding="async" />
{/snippet}

{#if logo?.website}
  <a class={['provider-logo',size]} href={logo.website} rel="noreferrer">
    {@render image(logo.file,provider?.name ?? providerId)}
  </a>
{:else if logo}
  <span class={['provider-logo',size,providerId === 'dynadot' && 'minimum-mark']} aria-hidden="true">
    {@render image(logo.file,'')}
  </span>
{:else if !provider || provider.synthetic}
  <span class={['provider-logo',size,'fallback']} aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <rect x="3.5" y="3.5" width="17" height="17" rx="3" />
      <path d="M8 12h8m-4-4v8" />
    </svg>
  </span>
{/if}

<style>
  .provider-logo {
    display: grid;
    place-items: center;
    flex: none;
    inline-size: 2.5rem;
    block-size: 2.5rem;
    padding: 0.4rem;
    border: 1px solid var(--border);
    border-radius: 0.55rem;
    background: #fff;
  }

  .provider-logo.small {
    inline-size: 2.125rem;
    block-size: 2.125rem;
    padding: 0.35rem;
  }

  .provider-logo.large {
    inline-size: 3rem;
    block-size: 3rem;
    padding: 0.5rem;
  }

  .provider-logo.minimum-mark {
    padding: 1px;
  }

  .provider-logo.fallback {
    background: var(--surface-muted);
    color: var(--muted);
  }

  img, svg {
    inline-size: 100%;
    block-size: 100%;
    object-fit: contain;
  }
</style>
