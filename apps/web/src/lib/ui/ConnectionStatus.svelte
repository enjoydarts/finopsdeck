<script lang="ts">
  import { t, type Locale } from '$lib/i18n';
  import { findProvider } from '$lib/providers';
  import { connectionStatus } from './measurements';

  let { locale, providerId, status }: { locale: Locale; providerId: string; status: string } = $props();
  let synthetic = $derived(findProvider(providerId)?.synthetic);
</script>

{#if synthetic}
  <span class="tag tag-synthetic">{t(locale, 'connections.synthetic')}</span>
{/if}
{#if !synthetic || status !== 'connected'}
  <span class={[
    'tag',
    status === 'connected' ? 'tag-good' : status === 'partial' ? 'tag-warning' : 'tag-neutral'
  ]}>{connectionStatus(locale, status)}</span>
{/if}
