<script lang="ts">
  import { t, type Locale } from '$lib/i18n';
  import type { ThemePreference } from '$lib/server/theme';

  let { locale, reverse = false, theme = 'system' }: {
    locale: Locale;
    reverse?: boolean;
    theme?: ThemePreference;
  } = $props();

  const light = { horizontal: '/brand/logo-horizontal.svg?v=3', mark: '/brand/logo-mark.svg?v=3' };
  const dark = { horizontal: '/brand/logo-horizontal-reverse.svg?v=3', mark: '/brand/logo-reverse.svg?v=3' };
  let artwork = $derived(reverse || theme === 'dark' ? dark : light);
  let followsSystem = $derived(!reverse && theme === 'system');
  let name = $derived(t(locale, 'brand.name'));
</script>

<span class="brand">
  <picture class="brand-horizontal">
    {#if followsSystem}
      <source media="(prefers-color-scheme: dark)" srcset={dark.horizontal} />
    {/if}
    <img src={artwork.horizontal} alt={name} width="340" height="64" />
  </picture>
  <picture class="brand-mark">
    {#if followsSystem}
      <source media="(prefers-color-scheme: dark)" srcset={dark.mark} />
    {/if}
    <img src={artwork.mark} alt={name} width="70" height="64" />
  </picture>
</span>
