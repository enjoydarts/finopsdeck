<script lang="ts">
  import { findProvider } from '$lib/providers';

  let { providerId, size = 'medium' }: { providerId: string; size?: 'small' | 'medium' | 'large' } = $props();
  let src = $derived(findProvider(providerId)?.synthetic === false ? '/provider-logos/' + providerId + '.svg' : undefined);
</script>

<span class={['provider-logo', size, !src && 'fallback']} aria-hidden="true">
  {#if src}
    <img {src} alt="" width="32" height="32" loading="lazy" decoding="async" />
  {:else}
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <rect x="3.5" y="3.5" width="17" height="17" rx="3" />
      <path d="M8 12h8m-4-4v8" />
    </svg>
  {/if}
</span>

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
